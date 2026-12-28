# Intent

A pinned run whose Codex segment the governor denies can never finish, but the engine says it can. Fitness-app runs `2026-12-28-pwa-modality-chart-r9` and `-r10` were denied with `segment-quota`. Each run stays in `EXECUTING_IMPLEMENTATION` with `lastError` null and `continuation` `resume` / `INFRASTRUCTURE_RETRY`. Every resume then fails in recovery, because the engine never dispatches the same operation twice and a denied operation has no segment to recover. This holds for a denial that is not terminal too, such as `segment-busy`.

The denial also arrives late. The governor refuses a segment once the segments counted in its state root, across all runs, reach `segments.instanceMaxSegments`. `assessImplementationRoute` does not look at that count, so it reports the route as eligible. The run is registered, opens a segment lease and runs the base check before it is denied, and it cannot be continued after the operator raises the limit.

## Goal

A denied segment ends the run as `FAILED` with the denial in `lastError`, so `shell status --json` and `shell watch --json` report it with continuation `stop` / `HALTED`. A used-up instance segment quota is found when the route is assessed, before registration, the lease and the base check, so the same run can be resumed after the operator raises the limit.

## Non-goals

- Do not change the quota value, the operator policy or the ledger. Raising `instanceMaxSegments` stays an operator decision.
- Do not retry a denied segment, and do not make `resume --retry` accept this failure.
- Do not change the run state for a segment outcome other than `denied`. A `failed`, `held` or `rejected` outcome still throws.
- Do not change the continuation of a run stopped at route assessment. It stays in `PREPARING_WORKSPACE` with `resume` / `INFRASTRUCTURE_RETRY`, which works once the limit is raised.
- Do not assess the route at `shell start` or before plan freeze. The spec and plan critics still run before the quota is checked.
- Do not check the other governor limits (cost ceiling, run limits, concurrency) at assessment.
- Do not close the segment lease of a denied run or change `shell discard` and `prune-runs`, which still refuse a run with an open lease.
- Do not touch the fitness-app repository, qualify a canary, or pass `--skip-canary`.

## Owning context

agent-sdlc pinned Codex route in `workflow`, and its native launcher in `cli`.

## Touched surfaces

- workflow/pinned-codex-workflow.ts
- workflow/pinned-segment-denial.spec.mjs
- cli/native-codex.ts
- cli/pinned-segment-quota.spec.mjs
- cli/README.md

## Invariants and constraints

- This spec builds on `01-pinned-segment-non-completion-reports-its-reason`, which must land first. It uses the `segmentStatus`, `segmentReason` and `segmentTerminal` metadata that spec adds to the handoff and recovery errors.
- In `executePinnedCodexQualification`, an `SdlcError` with code `OPERATION_NOT_PERMITTED` and `segmentStatus` `denied`, thrown by the handoff or by recovery, becomes one `RUN_FAILED` transition to `FAILED`. Any other error is rethrown unchanged.
- `lastError` keeps the code and message of the caught error. Its metadata is `{ reason: 'PINNED_SEGMENT_DENIED', segmentStatus, segmentReason, segmentTerminal, taskId }`.
- The quota rule lives in the `assessImplementationRoute` wrapper of `createNativeCodexWorkspace`. It counts segments in every ledger envelope of the state root whose usage kind is not `proven-no-execution`, as the governor's own admission does. When the count is at or above `segments.instanceMaxSegments`, the assessment has `eligible` false and `reason` `segment-quota`.
- `segment-quota` replaces every assessment reason except `route-not-eligible`. An `api-call` assessment is never changed. The policy digest check still runs first.
- The assessment only reads the ledger. The governor's admission stays the authority, so a quota used up between assessment and dispatch still ends in a denial.
- Touched source files stay within 500 lines and 20480 bytes.

## Public contract impact

A pinned run with a denied segment is reported as `FAILED` instead of returning an `OPERATION_NOT_PERMITTED` error. A used-up quota is reported as `TASK_PLAN_INVALID` with reason `GOVERNOR_ROUTE_NOT_ELIGIBLE` and `governorReason` `segment-quota`. No flag, receipt or artifact changes.

## Acceptance criteria

1. AC-01: A denied segment fails the run. Given a pinned graph whose governor denies the segment. Then the run is stored as `FAILED` after one dispatch, with reason `PINNED_SEGMENT_DENIED` and the governor reason in `lastError`. Cases: AC-01.1: a terminal `segment-quota` denial; AC-01.2: a `segment-busy` denial that is not terminal; AC-01.3: the continuation of the stored run is `stop` / `HALTED`.
2. AC-02: A run already stuck on a denial fails on its next resume. Given a run whose handoff was lost after the denial was recorded, so it is in `EXECUTING_IMPLEMENTATION` with an open lease. Then the next graph pass stores it as `FAILED` without a second dispatch. Cases: AC-02.1: the stored run is `FAILED` with the recorded denial reason; AC-02.2: the segment was dispatched once and `recoverImplementationOperation` was not called.
3. AC-03: Other outcomes keep their behavior. Given a pinned graph whose governor returns a segment outcome with status `failed`. Then the graph throws and the run state does not change. Cases: AC-03.1: the error reason is `PINNED_SEGMENT_NOT_COMPLETED` and the run stays in `EXECUTING_IMPLEMENTATION`.
4. AC-04: A used-up quota makes the route ineligible. Given a native workspace over a real ledger and a policy with `instanceMaxSegments` 2. Then the assessment reports `segment-quota` only when two counted segments exist. Cases: AC-04.1: two counted segments in two runs give `eligible` false and `segment-quota`; AC-04.2: one counted segment does not give `segment-quota`; AC-04.3: a `proven-no-execution` segment is not counted; AC-04.4: a request for another route keeps `route-not-eligible`.
5. AC-05: A run stopped by the quota can continue. Given a pinned graph whose route assessment reports `segment-quota`. Then the run stops before registration and continues once the assessment is eligible. Cases: AC-05.1: the error carries `governorReason` `segment-quota`, with no registration, no lease and no base check; AC-05.2: the next graph pass with an eligible assessment registers the run and dispatches the segment.

## Failure defenses

- Returning `stop` / `HALTED` from the continuation while the run stays in `EXECUTING_IMPLEMENTATION` with `lastError` null is not a success.
- Failing the run for every `OPERATION_NOT_PERMITTED` error, including integrity failures, is not a success.
- Raising or ignoring the quota, or removing ledger files to make room, is not a success.
- Proving AC-04 with a stubbed ledger or a stubbed assessment wrapper is not a success.

## Verification plan

- The `denied-segment-task` owns AC-01, AC-02, AC-03 and AC-05 in `workflow/pinned-segment-denial.spec.mjs`. The cases run `exercisePinnedCodexGraph` from `testing/pinned-codex-workflow-fixture.mjs` with its `probe` option and a `rehearsal` whose `governor()` supplies the fake registration and segment. No file under `testing/` changes.
- The `segment-quota-task` owns AC-04 in `cli/pinned-segment-quota.spec.mjs`. The cases build ledger envelopes with `withSegmentFixture` from `testing/governor-segment-fixture.mjs`, write them with `ModelUsageLedger`, and call `createNativeCodexWorkspace`. They need no Codex installation, because `segment-quota` replaces `runtime-unqualified`.
- Each case is a `node:test` title citing `@ac` and `@case`. The task command is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- `cli/README.md` states that the quota counts all runs in the state root, that a run stopped by it can be resumed after the operator raises `instanceMaxSegments` and rebinds `expectedPolicyDigest`, and that a denied segment ends the run.

## Unresolved questions

_None_

## Assumptions

- The governor (`@evelbulgroz/model-usage-govenor` 1.4.0) admits no segment for a denied operation, so nothing ran and no recovery is needed.
- The count repeats a rule the governor owns, because its assessment does not report the quota. If a later governor version reports it, the wrapper rule can be removed.
- The run authorization is still valid when the operator resumes. An expired authorization still stops the run.
