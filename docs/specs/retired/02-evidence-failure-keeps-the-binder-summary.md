# Intent

Status: retired 2026-12-12 (implemented on `74c3e24`). This file is no longer a `check-spec` goal.

## Goal

When the final implementer attempt fails with `failureReason` `evidence-failed`, keep the repair feedback that the next attempt would have seen. `evidenceSummary` on the failed result is that feedback sliced to 500 UTF-16 code units. When `evidence.pass` is false and `evidence.summary` is a non-empty string, that string is the feedback. When `evidence.summary` is absent or a zero-length string, the feedback is `verification.output`. When that output is also absent or a zero-length string, the result keeps today's message. The thrown `TASK_EXECUTION_FAILED` message places a present summary after the failure reason and before the implementer's `lastSummary`. `failureReason` stays `evidence-failed`.

The motivating host run is `2026-12-12-pwa-volume-empty-periods-3`. Vitest had already passed the cited cases, the repair text listed those cases as uncovered, and the stored `lastError` was the implementer's claim that the targeted suite passed.

## Non-goals

- Inserting `--` before appended pnpm script arguments. `docs/specs/retired/01-pnpm-test-forwards-json-reporter.md` owns that argv.
- Changing `parseTestExecutionEvidence`, accepting Vitest's pretty reporter, or treating posttest TAP as case evidence.
- Adding an implementer attempt, raising `MINIMAL_MAX_ATTEMPTS`, or editing the repair-budget tests except where a deep-equal must gain `evidenceSummary`.
- Rewriting checkpoint mismatch diagnostics. An existing `checkpointFailure` object stays on the result and on the error metadata.
- Editing `execution/task-verification-plan.ts`, `execution/ac-author-feedback.ts`, or `workflow/nodes/execute-tasks.ts`. The run failure already copies this error message into `lastError.message`.
- Adding scored evidence files to the task header. `docs/specs/retired/04-task-header-names-the-evidence-file.md` owns that prompt text.
- Qualifying or merging a canary. Editing `execution/task-executor.ts` changes `boundedPlanningHash`.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- execution/evidence-failure-message.ts
- execution/evidence-failure-message.spec.mjs
- execution/evidence-failure-summary.spec.mjs
- execution/minimal-executor.ts
- execution/minimal-executor-types.ts
- execution/task-executor.ts
- execution/minimal-checkpoint-evidence.spec.mjs
- execution/removed-paths.spec.mjs

## Invariants and constraints

- `evidenceSummary` is set only on a terminal result whose `failureReason` is `evidence-failed` and whose repair feedback is a non-empty string. The string is `String.prototype.slice(0, 500)` of that feedback. No ellipsis is added.
- The repair feedback is the same string the non-terminal return already uses. A missing authored file uses the missing-path sentence. A removed path that is still on disk uses `AUDIT_REQUIRED: Cannot complete until every removed path is absent. Still on disk: ` plus that path. A static check uses its returned string. A checkpoint throw uses the error message. When `evidence.pass` is false and `evidence.summary` is a non-empty string, that string is the feedback. When `evidence.summary` is absent or a zero-length string, the feedback is `verification.output`.
- A `verification-failed` result does not store `verification.output` in `evidenceSummary`. A governor failure and a continued attempt do not gain `evidenceSummary`.
- `withLastSummary` still copies the implementer's `complete` summary into `lastSummary` and leaves `evidenceSummary` in place.
- When `evidenceSummary` is absent, `formatTaskFailureMessage` returns the current message with no added period after the failure reason.
- When `evidenceSummary` is present, the message is `Implementer failed for task <taskId>: <failureReason>. <evidenceSummary>` plus the existing ` (implementer's last message: <lastSummary>)` parenthesis when `lastSummary` is present.
- Error metadata gains `evidenceSummary` only when the result has one. `lastSummary`, `failureReason`, and source-mismatch fields stay as they are today.
- `execution/minimal-executor.ts` is 460 lines and 19284 bytes. `execution/task-executor.ts` is 449 lines and 17963 bytes. Both stay at or under 500 lines and 20480 bytes. New message formatting lives in `execution/evidence-failure-message.ts`.
- `execution/minimal-checkpoint-evidence.spec.mjs` updates only the deep-equal failed results whose fixture now has repair feedback. Those results gain `evidenceSummary`. Other assertions in that file stay. `execution/removed-paths.spec.mjs` updates the still-present deep-equal so it includes `evidenceSummary`. That test title stays unchanged.

## Public contract impact

The `TASK_EXECUTION_FAILED` message and `lastError.metadata.evidenceSummary` include the capped repair feedback when the final attempt failed evidence. When `evidence.summary` is absent or a zero-length string, that capped feedback is `verification.output`. `failureReason` remains `evidence-failed`. Exit codes, continuation actions, and the acceptance-evidence command stay unchanged.

## Acceptance criteria

1. AC-01: The final evidence failure keeps the repair feedback. Given a minimal executor whose final attempt fails. Then a non-empty repair string becomes `evidenceSummary` sliced to 500 UTF-16 code units, an empty repair string omits `evidenceSummary`, a `verification-failed` result has no `evidenceSummary`, and an earlier attempt still returns the full feedback without a failed result. Cases: AC-01.1: static feedback `ac-coverage failed` is the `evidenceSummary` after the default three attempts; AC-01.2: execution feedback `Required evidence is absent` is the `evidenceSummary`; AC-01.3: a missing authored file stores the missing-path sentence as `evidenceSummary`; AC-01.4: a thrown checkpoint `Error` whose message is `Evidence command timed out` stores that message as `evidenceSummary`; AC-01.5: a chosen repair string of 600 `x` characters, including `verification.output` when `evidence.summary` is absent, yields an `evidenceSummary` of 500 `x` characters; AC-01.6: a `verification-failed` result has no `evidenceSummary`; AC-01.7: removed path `services/billing/src/old.ts` still on disk stores the removed-path sentence naming that path as `evidenceSummary`; AC-01.8: `evidence.pass` is false, `evidence.summary` is absent or a zero-length string, and `verification.output` is `suite stdout`, so `evidenceSummary` is `suite stdout`; AC-01.9: `evidence.pass` is false, `evidence.summary` is absent or a zero-length string, and `verification.output` is absent or a zero-length string, so the result has no `evidenceSummary`.
2. AC-02: The operator message shows the binder text before the implementer summary. Given `formatTaskFailureMessage` for a failed minimal result. Then an absent `evidenceSummary` keeps `Implementer failed for task <taskId>: <failureReason>` with the current parenthesis and with no added period, and a present `evidenceSummary` inserts `. ` and that summary before the parenthesis. Cases: AC-02.1: no `evidenceSummary` and a `lastSummary` keeps the current parenthesis form; AC-02.2: both fields produce the failure reason, a period, the summary, then the parenthesis; AC-02.3: `evidenceSummary` without `lastSummary` has no parenthesis; AC-02.4: thrown metadata `evidenceSummary` equals the capped summary and `lastSummary` stays the implementer text; AC-02.5: a source-mismatch checkpoint still copies `candidateTreeSha` and `sourceMismatch` onto metadata.

## Failure defenses

- Absent or zero-length `evidence.summary` with non-empty `verification.output` stores that output, sliced to 500 UTF-16 code units.
- Absent or zero-length `evidence.summary` together with absent or zero-length `verification.output` omits `evidenceSummary` and leaves the current message unchanged.
- A continued attempt still receives the full feedback in the next prompt.
- `verification-failed` does not copy command stdout into `evidenceSummary`.
- The 500-unit slice does not split the failure reason or the implementer parenthesis.
- Source-mismatch metadata remains on the error when a checkpoint summary is also present.
- `execution/task-verification-plan.ts` and `workflow/nodes/execute-tasks.ts` stay unchanged.

## Verification plan

- Add `execution/evidence-failure-message.spec.mjs` for AC-02.1 through AC-02.3. Each title cites `@ac AC-02` and one `@case` id, and the body calls `assert.` directly.
- Extend the minimal-executor fixtures for AC-01.1 through AC-01.9 in a new `execution/evidence-failure-summary.spec.mjs` if `execution/minimal-executor.spec.mjs` cannot accept the cases under its byte ceiling. That file is 474 lines and 19221 bytes. AC-01.7 asserts the removed-path sentence for `services/billing/src/old.ts`. AC-01.8 and AC-01.9 assert the `verification.output` fallback and the absent-summary omission.
- Update the deep-equal failed results in `execution/minimal-checkpoint-evidence.spec.mjs` for the static miss, the missing authored file, and the absent-evidence validator so each expected result includes `evidenceSummary`.
- Update the still-present deep-equal in `execution/removed-paths.spec.mjs` so the expected result includes `evidenceSummary`. Leave that test title unchanged.
- Prove AC-02.4 and AC-02.5 through `TaskExecutor.executeMinimalTask`, using the existing source-mismatch fixture for AC-02.5.
- Run `pnpm run test:unit` from this repository. The task verification command is exactly `pnpm`, `run`, `test:unit`.

## Unresolved questions

_None_

## Assumptions

- This repository's host profile declares no `productEvidence`, so this goal has no obligations file.
- `docs/specs/retired/04-task-header-names-the-evidence-file.md` also edits `execution/task-executor.ts`, at the spec-summary call. This goal edits the `TASK_EXECUTION_FAILED` throw. Land these goals one at a time.
- The run-failed event already stores this error message, so `workflow/nodes/execute-tasks.ts` needs no edit.
