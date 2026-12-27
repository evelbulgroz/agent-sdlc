# Intent

Status: retired 2026-12-27 (implemented). This file is no longer a `check-spec` goal.

## Goal

On 2026-12-27 the pinned Codex run `2026-12-27-01-assessment-contribution-modality` finished the implementation segment and then lost the check result. The qualification checkout stayed in `EXECUTING_IMPLEMENTATION` at revision 13. The process exited 70 with code `TASK_EXECUTION_FAILED`, message `Independent task verification command failed`, and empty metadata. A later status read offered continuation action `resume` and reason `INFRASTRUCTURE_RETRY`. The segment ledger already had `usage.kind` `complete`, so that resume could not open another Codex segment.

The same runner and argv `pnpm --filter @fitness-app/assessment-service run test` was replayed on the unchanged base tree `d1793e83cf38b632fa9fbb7d98d45db8fcd4ce2d` and on the candidate tree `8850e0f2ed8a8ac7f1ece2bb8d194ad9c6f0872c`. Both snapshots had 4010 files and no `node_modules`. Both exited 1. The base run took 675 ms and the candidate run took 643 ms. Each returned the same 508 bytes. The output contained `sh: 1: bash: not found`, `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`, `spawn ENOENT`, and `Local package.json exists, but node_modules missing`. The quality charge for that check recorded `executionDurationMs` 639. Codex had already edited both declared files, 307 insertions and 52 deletions. Those edits never reached the package test. A base-snapshot run of this check would have exited 1 before the segment.

Prove that registered check on the base snapshot before a segment is admitted. Store a non-zero sandbox result on the run as `FAILED`, with the exit code and a bounded output tail. A later status read of that run is action `stop` and reason `HALTED`.

## Non-goals

- Do not mount host `bash`, host `node_modules`, or a network, and do not install packages inside the pinned sandbox.
- Do not edit `workflow/pinned-linux-runners.ts`, `execution/pinned-linux-process.ts`, `cli/continuation.ts`, `workflow/graph-topology.ts`, or `workflow/nodes/execute-tasks.ts`.
- Do not add a `SdlcError` code. The new reason strings live on `lastError.metadata.reason`.
- Do not edit `testing/registered-codex-handoff-fixture.mjs`. Its `{ code: 'TASK_EXECUTION_FAILED' }` assertions stay as they are.
- Do not change the fitness-app assessment spec, its verification argv, or run `2026-12-27-01-assessment-contribution-modality`.
- Do not edit `host/implementation-routes.md` in this spec.

## Owning context

workflow

## Touched surfaces

- workflow/pinned-codex-workflow.ts
- workflow/pinned-task-verification.ts
- workflow/pinned-check-baseline.spec.mjs
- testing/pinned-codex-workflow-fixture.mjs
- testing/pinned-check-baseline-fixture.spec.mjs
- testing/pinned-check-baseline-support.mjs
- testing/pinned-codex-setup-fixture.mjs
- workflow/qualify-frozen-route.spec.mjs

## Invariants and constraints

- The base check runs only when no segment lease exists, after the attempt claim and immediately before `executePinnedTaskSegment`. It uses `verificationRunner`, the frozen check argv, the same timeout and `maxOutputBytes` as the candidate check, and the base tree already resolved as `inputTree` from `binding.baseCommitSha`.
- Resolving the frozen check argv, `maxOutputBytes`, and secret paths currently happens only inside `verifyPinnedTaskCommand` and needs a segment receipt. `workflow/pinned-task-verification.ts` therefore exports one helper that runs the base check from the frozen task command without a receipt. It caps the timeout at 30000 ms like the candidate check, reserves and charges no quality budget, and stores no receipt. A denial while resolving the check (`OPERATION_NOT_PERMITTED`) is not converted and still propagates.
- A base runner that throws, is aborted, or returns unusable output (bad shape or output over `maxOutputBytes`) stores `FAILED` with reason `PINNED_CHECK_UNUSABLE` and no `exitCode`, and the segment is not called.
- Exit code 0 on that base snapshot still calls `executePinnedTaskSegment` once and then `verifyPinnedTaskCommand`. A passing candidate receipt is unchanged and stores no output tail.
- A matching segment lease does not run the base check and does not call `executePinnedTaskSegment` again. Recovery without verification input still throws `OPERATION_NOT_PERMITTED` with `metadata.reason` `PINNED_SEGMENT_RECOVERED`.
- `verifyPinnedTaskCommand` still throws `TASK_EXECUTION_FAILED`. The non-zero exit message stays `Independent task verification command failed`. The unusable-evidence message stays `Independent task verification did not finish with usable evidence`.
- `verifyPinnedTaskCommand` attaches `reason`, `exitCode` (non-zero path only), and `outputTail` to the `SdlcError` metadata of those two failures. `executePinnedCodexQualification` selects on `code` `TASK_EXECUTION_FAILED` plus a `metadata.reason` in the three values below, never on message text. It turns those failures, and a non-zero base check, into `runtime.transition` to `FAILED` (event `RUN_FAILED`, `activeModelOperationId` null) and returns that snapshot. Any other thrown error, including `REPORT_SOURCE_MISMATCH`, still propagates. `routeAfterTasks` already ends on `FAILED`. The function does not rethrow after that transition.
- `lastError.code` is `TASK_EXECUTION_FAILED`. `metadata.exitCode` is the runner exit code when the runner returned one. `metadata.outputTail` is the runner output when it is at most 2048 bytes, and otherwise the last 2048 bytes of that output. `metadata.taskId` is the task id, so the status projection shows the failure under `tasks[].failureMetadata`. `metadata.reason` is `PINNED_CHECK_BASELINE_FAILED`, `PINNED_CHECK_CANDIDATE_FAILED`, or `PINNED_CHECK_UNUSABLE`. The unusable path omits `exitCode`.
- Acceptance collection that throws `TASK_EXECUTION_FAILED` with `metadata.failureReason` `REPORT_SOURCE_MISMATCH` still rejects the transition. The stored state stays `EXECUTING_IMPLEMENTATION`.
- `computeContinuation` is not edited. A `FAILED` run with none of the existing repair or correction cards is already action `stop` and reason `HALTED`. `TASK_EXECUTION_FAILED` is not a governor-recoverable code.
- The candidate sentence in the graph fixture is `export const graphCandidate = true;` followed by a newline. `classifyPinnedFixtureSnapshot(snapshotDirectory, relativeFile)` returns `base` when that file is absent, `candidate` when its text is that sentence, and `rejected` for any other text. The runner returns `{ exitCode: 0, output: '' }` for `base`. It still asserts the sentence for `candidate` and still throws for `rejected`.
- `acceptedVerifiedCount(kind)` returns the inclusive bounds the fixture assertions use. `ordinary` accepts 1 and 2. `interrupted` accepts 0 and 1. `restart` accepts 0 and 1. The restart tuple still requires `launched` 1, and its other two entries stay 0.
- `workflow/pinned-codex-workflow.ts` and `workflow/pinned-task-verification.ts` stay at most 20480 bytes. The Linux runner mounts stay as they are: the git snapshot, Node, pnpm `package.json`, `bin`, and `dist`, and `/bin/sh`, with no `bash`, no `node_modules`, no network, and no install.

## Public contract impact

A pinned check that exits non-zero is stored as `FAILED` with `lastError.code` `TASK_EXECUTION_FAILED`, plus `metadata.reason`, `metadata.exitCode` when the runner returned one, and `metadata.outputTail`. A failing base check does not open a Codex segment. No new `SdlcError` code is added. Sandbox mounts stay the same. Continuation of that stored run is action `stop` and reason `HALTED`.

## Acceptance criteria

1. AC-01: The graph fixture treats a missing candidate file as a base call and returns exit code 0. Given classifyPinnedFixtureSnapshot for a directory that does not contain the candidate file. Then the result is base and the fixture verification result for base is exit code 0 with empty output. Cases: AC-01.1: an absent candidate file classifies as base and returns exit code 0 with empty output; AC-01.2: Given the file text is the candidate sentence named in Invariants. Then the classification is candidate; AC-01.3: Given acceptedVerifiedCount for ordinary, interrupted, and restart. Then ordinary accepts 1 and 2, interrupted accepts 0 and 1, and restart accepts 0 and 1.
2. AC-02: A non-zero check of the base snapshot denies the Codex segment and stores a terminal FAILED run. Given executePinnedCodexQualification with no segment lease and a verification runner that returns exit code 1 and output `sh: 1: bash: not found` for the base tree. Then the stored state is FAILED, lastError.code is TASK_EXECUTION_FAILED, lastError.metadata.reason is PINNED_CHECK_BASELINE_FAILED, lastError.metadata.exitCode is 1, lastError.metadata.outputTail contains `bash: not found`, the segment executor is not called, and computeContinuation of that state returns action stop and reason HALTED. Cases: AC-02.1: exit code 1 on the base tree stores that reason, exit code, and output tail and does not call the segment; AC-02.2: Given the base runner returns exit code 0. Then the segment executor is called once and the candidate check still runs; AC-02.3: Given a segment lease that already matches the attempt. Then the base runner is not called and executePinnedTaskSegment is not called; AC-02.4: Given base output of 3000 x characters followed by `bash: not found`. Then outputTail is 2048 bytes and ends with `bash: not found`.
3. AC-03: A non-zero candidate check stores a terminal FAILED run with the sandbox tail. Given a base runner result of exit code 0 and a candidate runner result of exit code 1 with output `ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`. Then the stored state is FAILED, lastError.code is TASK_EXECUTION_FAILED, lastError.message is `Independent task verification command failed`, lastError.metadata.reason is PINNED_CHECK_CANDIDATE_FAILED, lastError.metadata.exitCode is 1, lastError.metadata.outputTail contains that pnpm sentence, and computeContinuation of that state returns action stop and reason HALTED. Cases: AC-03.1: candidate exit code 1 stores that message, reason, exit code, and output tail; AC-03.2: Given the candidate run ends without a usable exit code. Then the stored state is FAILED, lastError.message is `Independent task verification did not finish with usable evidence`, lastError.metadata.reason is PINNED_CHECK_UNUSABLE, metadata has no exitCode, and computeContinuation returns action stop and reason HALTED; AC-03.3: Given acceptance collection throws TASK_EXECUTION_FAILED with metadata.failureReason REPORT_SOURCE_MISMATCH. Then the transition still rejects and the stored state stays EXECUTING_IMPLEMENTATION.

## Failure defenses

- Exit code 0 on the base snapshot still admits one segment and still verifies the candidate.
- The base probe holds no budget reservation, so an interrupted probe leaves nothing to recover. A retry re-runs the probe, and no attempt is debited before a segment opens.
- A matching open lease does not run a second base check or a second segment.
- Runner output of at most 2048 bytes is stored whole, including an empty string for exit code 1. Longer output keeps only the trailing 2048 bytes.
- An aborted or unusable candidate check stores `FAILED` with reason `PINNED_CHECK_UNUSABLE` and does not offer `INFRASTRUCTURE_RETRY`.
- `REPORT_SOURCE_MISMATCH` from acceptance collection still rejects and does not become this `FAILED` record.
- A present fixture file whose text is not the candidate sentence stays `rejected` and still throws.
- The sandbox does not gain `bash` or `node_modules`. A check the sandbox cannot run fails the base probe and spends no segment.
- Direct callers of `verifyPinnedTaskCommand` still observe `TASK_EXECUTION_FAILED`. The graph path persists `FAILED` and returns the snapshot.

## Verification plan

- AC-01 is proved by `testing/pinned-check-baseline-fixture.spec.mjs`, which calls `classifyPinnedFixtureSnapshot`, the base verification result, and `acceptedVerifiedCount`. `pnpm run test:unit` also runs `workflow/qualify-frozen-route.spec.mjs`, whose existing scenario names stay green.
- AC-02 is proved by `workflow/pinned-check-baseline.spec.mjs` through `executePinnedCodexQualification` and `computeContinuation`. The prove-base task adds those tests and does not add the AC-03 tests.
- AC-03 is proved by tests the record-candidate task appends to `workflow/pinned-check-baseline.spec.mjs`.
- AC-02 and AC-03 also cover the unusable base runner (throws, returns bad shape) storing `PINNED_CHECK_UNUSABLE` without calling the segment.
- Each task runs `pnpm run test:unit`.

## Unresolved questions

_None_

## Assumptions

- `testing/pinned-codex-workflow-fixture.mjs` is the only fixture defining `verificationRunner`; it currently reads the candidate file unconditionally and would throw on the base tree, which is why the fixture task lands first.
- The fixture task lands first and tolerates both the current verification counts and one extra base call. The production probe lands after that, so `pnpm run test:unit` stays green after each task.
- `testing/pinned-codex-workflow-fixture.mjs` is within 6 bytes of the 20480 byte ceiling, so the classifier and verifier helpers live in `testing/pinned-check-baseline-support.mjs`, and the shared `setup` moves from `workflow/qualify-frozen-route.spec.mjs` (also near the ceiling) to `testing/pinned-codex-setup-fixture.mjs`.
- The fixture checks cap output at `maxOutputBytes` 512, so AC-02.4 raises that bound to 4096 in its own scenario. Runner output above `maxOutputBytes` is unusable, not truncated.
- `workflow/pinned-codex-workflow.ts` is 12215 bytes and `workflow/pinned-task-verification.ts` is 9976 bytes. Both are under 20480 bytes before this change.
- The engine host profile declares no `productEvidence`, so this draft has no obligations file.
- The manifest is schema 1.0.0. The unit command is `pnpm run test:unit`.
- Mounting `bash` would not have made the assessment package test pass. The sandbox also has no `node_modules`, and this spec does not change that.
- This draft does not resume run `2026-12-27-01-assessment-contribution-modality`.
