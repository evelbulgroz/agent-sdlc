# Intent

Status: retired 2026-12-12 (implemented on `74c3e24`). This file is no longer a `check-spec` goal.

## Goal

When the frozen task plan has evidence obligations owned by the current task, insert each owned case id and its `testCases` file into the implementer task header. The line is a scored-file fact, in the same header as the authorized write paths. A plan with no evidence obligations leaves the header unchanged. The plan critic document stays unchanged.

The motivating host run is `2026-12-06-strength-e1rm-02-session-history`. Obligations bound AC-04.1 and AC-05.1 through AC-05.3 to `e1rm-session-write.spec.ts`. The header authorized that file and `session.use-cases.spec.ts`, and the candidate wrote the cases in `session.use-cases.spec.ts`.

## Non-goals

- Pasting `observableOutcome`, `setupAction`, `expectedResult`, `profileId`, `obligationId`, or `implementationPaths` into the header.
- Adding the evidence file to the plan-critic obligation index in `review/critic-input-packing.ts`.
- Editing `execution/task-verification-plan.ts`. That file is 496 lines.
- Changing which file the evidence binder accepts. A case cited from another file still fails the existing source check.
- Inserting `--` before pnpm script arguments. `docs/specs/retired/01-pnpm-test-forwards-json-reporter.md` owns that argv.
- Publishing repair feedback on the terminal task error. `docs/specs/retired/02-evidence-failure-keeps-the-binder-summary.md` owns that message.
- Qualifying or merging a canary. Editing `execution/task-executor.ts` changes `boundedPlanningHash`.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- execution/scored-evidence-files.ts
- execution/scored-evidence-files.spec.mjs
- execution/task-executor.ts

## Invariants and constraints

- Include a row only when `owner.kind` is `task`, `owner.id` equals this task's `taskId`, and `caseId` matches `AC-NN.N`. Skip a slice owner, another task, a null `caseId`, and a row with no `testCases` file.
- Emit one bullet per `testCases` entry, in obligation-array order and then `testCases` order. The bullet is `- <caseId> <file>`.
- The section heading is `Scored evidence files:`. Insert the heading and bullets immediately before the existing line `Package-local files may be inspected for prior art, but do NOT modify files outside the authorized mutation path prefixes.`
- When the owned set is empty, `evidenceObligations` is absent, or `evidenceObligations` is not an array, return the input summary unchanged and do not throw.
- Do not read `product-obligations.json` from the worktree. Read the frozen plan field `evidenceObligations`.
- `execution/task-executor.ts` is 449 lines and 17963 bytes. It stays at or under 500 lines and 20480 bytes. Formatting lives in `execution/scored-evidence-files.ts`. `executeMinimalTask` passes the composed summary to the implementer. `executeTask` passes `planEvidenceObligations(taskPlan)`.
- `execution/task-scope.ts` and `review/critic-input-packing.ts` stay unchanged.

## Public contract impact

The implementer prompt lists each owned case id and evidence file when the frozen plan carries those obligations. Task plan hash, the plan critic document, authorization paths, and the evidence binder stay unchanged.

## Acceptance criteria

1. AC-01: The header names each owned evidence file. Given a scoped summary that contains the package-local sentence and evidence obligations. Then the summary inserts `Scored evidence files:` and one `- <caseId> <file>` bullet per owned `testCases` file immediately before that sentence. Cases: AC-01.1: one file for AC-04.1 is one bullet; AC-01.2: two `testCases` files repeat AC-04.1 in array order; AC-01.3: another task's row is absent; AC-01.4: a null `caseId` is absent; AC-01.5: a slice owner is absent; AC-01.6: `observableOutcome`, `setupAction`, `expectedResult`, `profileId`, `obligationId`, and `implementationPaths` are absent from the summary.
2. AC-02: A plan without owned rows leaves the header unchanged. Given a scoped summary and no owned evidence row. Then the returned summary is the same string. Cases: AC-02.1: `evidenceObligations` is absent; AC-02.2: `evidenceObligations` is not an array; AC-02.3: every row belongs to another task.
3. AC-03: The implementer prompt receives the owned file. Given `executeMinimalTask` with a scoped summary that contains the package-local sentence. Then the first model prompt contains the owned bullet when obligations are passed, and it has no `Scored evidence files:` heading when they are not. Cases: AC-03.1: one owned AC-04.1 bullet appears in the first prompt and that row's `observableOutcome` does not; AC-03.2: omitted obligations leave the first prompt without `Scored evidence files:`; AC-03.3: `execution/task-executor.ts` contains the call `planEvidenceObligations(taskPlan)` and the call `implementerSpecSummary(`.

## Failure defenses

- A missing or non-array `evidenceObligations` field does not throw and does not change the summary.
- A slice-owned row and a null `caseId` add no bullet.
- The plan critic obligation index stays free of evidence file paths.
- `execution/task-verification-plan.ts` stays unchanged.
- The header does not add a repair instruction or a pnpm rule.

## Verification plan

- Add `execution/scored-evidence-files.spec.mjs`. Titles cite `@ac AC-01` or `@ac AC-02` with one `@case` id each. Each new test body calls `assert.` directly.
- Prove AC-03.1 and AC-03.2 through `TaskExecutor.executeMinimalTask` and the first governor prompt, using the existing minimal-executor fixture.
- Prove AC-03.3 by reading `execution/task-executor.ts` and asserting both call texts. Do not add a git worktree test for `executeTask`.
- Run `pnpm run test:unit` from this repository. The task verification command is exactly `pnpm`, `run`, `test:unit`.

## Unresolved questions

_None_

## Assumptions

- This repository's host profile declares no `productEvidence`, so this goal has no obligations file.
- A schema 2.0.0 task plan already carries `evidenceObligations` from the approved quality plan. A schema 1.0.0 plan has no such field.
- `docs/specs/retired/02-evidence-failure-keeps-the-binder-summary.md` also edits `execution/task-executor.ts`, at the `TASK_EXECUTION_FAILED` throw. This goal edits the spec-summary call. Land these goals one at a time.
