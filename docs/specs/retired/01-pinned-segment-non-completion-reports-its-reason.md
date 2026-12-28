# Intent

A pinned Codex task segment that ends without a completed outcome fails with the same opaque error as a dozen unrelated integrity checks, and the run is then stuck. Fitness-app run `2026-12-28-pwa-modality-chart-r9` recorded `MODEL_OPERATION_REQUESTED` at revision 12, and the authorization reply exited 70 with `OPERATION_NOT_PERMITTED: Governed task segment has no current, closed completion`. `shell watch` then fails with `OPERATION_NOT_PERMITTED: Pinned segment recovery is not proven` (`PINNED_SEGMENT_RECOVERY_REQUIRED`).

Codex never launched in that run. The governor ledger holds no segment for it, only a denial with reason `segment-quota` and `terminal` true. Run `-r10` was denied the same way. Neither error says so, and the cause was found only by opening the ledger by hand.

In `workflow/task-segment-handoff.ts` (`executePinnedTaskSegment`) the line `if (!authorityUsed || outcome.status !== 'completed' || !('proposal' in outcome)) return stop();` discards the status and reason the governor returned. In `workflow/task-segment-recovery.ts` (`recoverPinnedTaskSegment`) the line `if (!matches(before)) return deny();` discards the recorded denial it has just inspected. An operator cannot tell a quota denial or a Codex failure from a tampered binding.

## Goal

When the governor returns a segment outcome that is not `completed`, the thrown `SdlcError` carries metadata naming the outcome, so `shell reply --json` shows why the segment ended. When recovery then finds a recorded denial for the same operation, its error carries the same outcome fields, so `shell watch --json` shows why the run is stuck. Error codes and messages do not change, and every other `stop()` and `deny()` site keeps its current behavior.

## Non-goals

- Do not change which outcomes are accepted, what recovery requires as proof, run state transitions, retries, budgets or the exit code.
- Do not make a non-completed segment recoverable or retry it. That is a separate decision.
- Do not persist the outcome or change `shell status`, which keeps showing `lastError` null for such a run. Do not change human (non `--json`) output, which prints only the code and message.
- Do not change the `resume` / `INFRASTRUCTURE_RETRY` continuation for a terminal denial. That is a separate defect.
- Do not change the governor segment quota, its policy or its ledger.
- Do not put prompts, candidate contents, secrets or environment values in the metadata.
- Do not touch the fitness-app repository, qualify a canary, or pass `--skip-canary`.

## Owning context

agent-sdlc pinned task segment handoff and recovery in `workflow`.

## Touched surfaces

- workflow/task-segment-handoff.ts
- workflow/task-segment-recovery.ts
- workflow/task-segment-handoff-outcome.spec.mjs

## Invariants and constraints

- The outcome fields are `segmentStatus`, `segmentReason` and `segmentTerminal`. Status and reason are copied from the governor outcome as strings cut to 200 characters, and are null when absent. `segmentTerminal` is the outcome's boolean `terminal`, and null when absent. No other outcome field is copied. One helper builds these fields for both files.
- The handoff error metadata is `{ reason: 'PINNED_SEGMENT_NOT_COMPLETED', segmentStatus, segmentReason, segmentTerminal }`. The code stays `OPERATION_NOT_PERMITTED` and the message stays `Governed task segment has no current, closed completion`.
- The outcome status is checked before `authorityUsed`, so a governor `rejected` outcome, which arrives with `authorityUsed` false, is reported. A `completed` outcome with `authorityUsed` false or without a `proposal` still throws the plain `stop()`.
- The recovery error keeps its code, its message and `reason: 'PINNED_SEGMENT_RECOVERY_REQUIRED'`. It gains the outcome fields only where the first inspection returns status `denied` with the lease's `runId` and `operationId`. Recovery still rejects, does not call `recoverImplementationOperation`, and appends no event.
- Both touched source files stay within 500 lines and 20480 bytes.

## Public contract impact

None for flags, receipts, artifacts, exit codes or human output. The JSON error of `shell reply --json` and `shell watch --json` gains metadata in the cases above.

## Acceptance criteria

1. AC-01: A failed segment names its outcome. Given a governor whose `executeTaskSegment` uses its authority and returns status `failed` with reason `transport`. Then `executePinnedTaskSegment` rejects with metadata naming that outcome. Cases: AC-01.1: the code is `OPERATION_NOT_PERMITTED` and the message is the existing text; AC-01.2: `metadata.reason` is `PINNED_SEGMENT_NOT_COMPLETED`, `segmentStatus` is `failed`, `segmentReason` is `transport` and `segmentTerminal` is null.
2. AC-02: A segment that was never launched names its outcome. Given a governor that returns status `denied` with reason `segment-quota` and terminal true, and another that returns status `rejected` with reason `implementation-authority` without using its authority. Then `executePinnedTaskSegment` rejects with metadata naming that outcome. Cases: AC-02.1: the denial gives `segmentStatus` `denied`, `segmentReason` `segment-quota` and `segmentTerminal` true; AC-02.2: the rejection gives `segmentStatus` `rejected` and `segmentReason` `implementation-authority`.
3. AC-03: Metadata is bounded and absent values are null. Given an outcome whose reason is 500 characters long, and another whose reason is null. Then the long value is cut and the missing value is null. Cases: AC-03.1: the 500 character reason is cut to 200 characters; AC-03.2: a null reason gives `segmentReason` null.
4. AC-04: Other integrity failures are unchanged. Given completed outcomes that each break one integrity check. Then each rejects with the existing message and empty metadata. Cases: AC-04.1: authority not used; AC-04.2: no proposal; AC-04.3: the recorded evidence hash differs.
5. AC-05: Recovery names a recorded denial. Given a segment whose handoff was denied with `segment-quota`, and a governor whose `inspectImplementationOperation` returns an outcome for it. Then `recoverPinnedTaskSegment` rejects with reason `PINNED_SEGMENT_RECOVERY_REQUIRED`. Cases: AC-05.1: the recorded denial adds `segmentStatus` `denied`, `segmentReason` `segment-quota` and `segmentTerminal` true, with no call to `recoverImplementationOperation` and no new event; AC-05.2: a null inspection adds no segment fields; AC-05.3: a denial for another operation id adds no segment fields.

## Failure defenses

- Catching the error in the CLI and printing the outcome from somewhere else, while `stop()` stays opaque, is not a success.
- Adding the outcome to every `stop()` or `deny()` site, or to the message text, is not a success.
- Proving the cases with a hand-built error instead of the real `executePinnedTaskSegment` and `recoverPinnedTaskSegment` paths is not a success.

## Verification plan

- The task owns AC-01 to AC-05 in the new file `workflow/task-segment-handoff-outcome.spec.mjs`. Each case is a `node:test` title citing `@ac` and `@case`. The cases use `setup` from `testing/pinned-codex-setup-fixture.mjs` and `registerCliTaskFixture` from `testing/registered-cli-bridge-fixture.mjs`, with a fake governor defined in the new file. No file under `testing/` changes.
- The task command is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- After this lands, run `shell watch --json` on a fitness-app run that was denied. It should name `segment-quota`. That is not part of the acceptance criteria. A fresh pinned run is denied again until the operator resolves the segment quota.

## Unresolved questions

_None_

## Assumptions

- The governor (`@evelbulgroz/model-usage-govenor` 1.4.0) returns `rejected` with a reason, `denied` with a reason and `terminal`, or an inspected segment with status `failed`, `held`, `in-progress` or `completed` and a reason that may be null.
- `inspectImplementationOperation` returns a recorded denial with status `denied`, `runId`, `operationId`, `reason` and `terminal`.
- The stuck runs `-r9` and `-r10` stay unrecoverable after this change. It only reports why.
