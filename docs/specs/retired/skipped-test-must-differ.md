# Intent

Status: retired 2026-12-16 (implemented on `348a5ba`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

A `complete` is refused while an authored test path that the task command does not run still has the same bytes as the task parent. The refusal is an `AUDIT_REQUIRED` sentence from `presenceSentence`, so the existing one-continuation rule keeps that sentence in the attempt and the model can edit the file before the attempt ends.

`omittedRunnableTestPaths` decides which authored test paths the command does not run. `unchangedSkippedTestSentence` builds the sentence from those paths. `executeMinimalTask` passes both into the minimal executor, using the task parent tree for the byte compare. A path the command does run, a path absent from the parent, and a path whose bytes already differ produce no sentence. A parent read that does not confirm that absence fails the task before verification.

Fitness-app run `2026-12-16-pwa-strength-e1rm-selection` completed `chart-page` with `e2e/strength-e1rm.spec.ts` listed and left byte-identical. The file already existed, so the missing-file check passed. The unit command never ran it. The page and the unit specs had changed, so the task tree was not empty.

## Non-goals

- Running a dropped test file, including a Playwright `test:e2e` script, during `complete`.
- Rejecting a plan in `check-spec` because a test path is omitted.
- Rejecting a one-byte edit of a skipped test. Byte difference is the gate.
- Interpreting shadow prose such as a forbidden call or an argument order.
- Changing `selectRunnableTests`, `presenceStay`, `feedbackAfterWrite`, `capResidue`, or `acceptEmptyDelta`.
- Raising an attempt, tool-call, wall, path, score, or token ceiling.
- Editing `roles/defaults/protocol/implementer.md`, `roles/defaults/roles/implementer.json`, or `roles/defaults/protocol/specifier.md`.
- Editing a host copy of the specification skill, including the fitness-app copy.
- Editing the fitness-app repository, resuming a fitness-app run, or qualifying a canary.
- Adding an execution path to `testing/navigability-exceptions.json`.

## Owning context

execution

## Touched surfaces

- execution/task-verification-plan.ts
- execution/minimal-verification.ts
- execution/minimal-executor.ts
- execution/minimal-executor-types.ts
- execution/task-executor.ts
- execution/omitted-runnable-tests.spec.mjs
- execution/unchanged-parent-test.spec.mjs

## Invariants and constraints

- `omittedRunnableTestPaths(task, packageJson)` returns repo-relative authored test paths, in authored order, without duplicates. A path qualifies only when `isTestFilePath` accepts it and it sits under `targetPackage`.
- A returned path is one `selectRunnableTests` does not include, unless the declared verification argv contains that package-relative path or that repo-relative path as one argument. An argument that is only a directory prefix does not count.
- When `selectRunnableTests` returns null, the function returns the in-package e2e paths only if every in-package authored test path has an `e2e` segment, `scripts.test` matches the unit-runner pattern, and `scripts.test:e2e` is missing or does not match that pattern. Every other null selection returns an empty list. Paths listed on the declared argv are still removed.
- The unit-runner pattern stays `vitest`, `jest`, or `node --test`. `playwright test` does not match it. `selectRunnableTests` and its e2e partition stay as they are.
- The unchanged sentence is exactly `AUDIT_REQUIRED: Cannot complete until this pre-existing authored test path differs from the task parent. The passing command does not run it. Unchanged: ` plus the unchanged paths joined by `, `.
- `unchangedSkippedTestSentence` lists a skipped path only when the worktree file is a regular file and `readParentFile` returns bytes equal to that file. A null parent result, a missing worktree file, and unequal bytes omit the path. An empty remainder returns null. Comparison is raw bytes, with no trimming. A throw from `readParentFile` is not a null result, and the sentence function does not catch it.
- `presenceSentence` returns the missing-file sentence when `auditGate` is true, otherwise the removed-path sentence, otherwise the unchanged sentence. The first of those that is non-null wins.
- Omitted `skippedTestPaths` and an omitted `readParentFile` produce no unchanged sentence. Existing minimal-executor fixtures keep today's results.
- `executeMinimalTask` always passes `omittedRunnableTestPaths(task, packageJson)` and a reader for `parentTreeSha`. The reader uses the executor `gitCli`. `git ls-tree -r <parentTreeSha> -- <repoRelativePath>` decides presence. A throw or a non-zero exit propagates. Exit 0 with empty stdout is a confirmed missing path and returns null. Any other stdout propagates, except one line whose type is `blob`, whose object id is 40 hex digits, and whose path is that repo-relative path. That object id is read with `git cat-file blob`. Exit 0 returns those bytes, including a zero-length buffer, with no trimming. A throw or a non-zero exit from `git cat-file blob` returns null only when `git cat-file -e` on that same object id exits 1. Every other `cat-file` failure propagates. `executeMinimalTask` does not turn a propagated read into null, an unchanged sentence, or `evidence-failed`. It marks the task failed and rethrows the original error, and the verification command does not run.
- `presenceStay`, `feedbackAfterWrite`, and `capResidue` stay as they are. The unchanged sentence does not start with `AUDIT_REQUIRED (candidateDigest=`, so a write does not replace it. A write that changes the bytes makes the sentence null and clears the remembered sentence.
- `finishTaskExecution` still receives `acceptEmptyDelta: true` from `executeMinimalTask`.
- Each edited production file stays at or under 500 lines and 20480 bytes. `execution/minimal-executor.ts` gains only the `presenceSentence` call. The sentence function lives in `execution/minimal-verification.ts`. The classifier lives in `execution/task-verification-plan.ts`. The git reader lives in `execution/task-executor.ts`.
- New proof tests are new files. Do not add cases to `execution/task-verification-plan.spec.mjs` or `execution/complete-while-missing.spec.mjs`. Each new title cites one `@ac` and one `@case`.

## Public contract impact

None. No CLI flag, task-manifest field, store schema, or role limit changes. `MinimalExecutorInput` gains optional `skippedTestPaths` and `readParentFile`. Callers that omit them keep today's completion behavior. A presence failure is still `status` `failed` and `failureReason` `evidence-failed`, with `evidenceSummary` set to the sentence. An unexpected parent-read error is not that sentence: `executeMinimalTask` marks the task failed and rethrows the original error.

## Acceptance criteria

1. AC-01: `omittedRunnableTestPaths` returns the authored test paths the task command does not run. Given a task and its package.json. Then the result follows the classifier rules in Invariants. Cases: AC-01.1: Given package name `@fixture/pkg`, targetPackage `pkg`, test script `vitest run`, test:e2e script `playwright test`, verification command `pnpm --filter @fixture/pkg test`, and authored paths `pkg/src/page.spec.tsx` then `pkg/e2e/flow.spec.ts`. Then the result is `['pkg/e2e/flow.spec.ts']`; AC-01.2: Given those scripts and only `pkg/src/page.spec.tsx`. Then the result is `[]`; AC-01.3: Given those scripts and only `pkg/e2e/flow.spec.ts`. Then the result is `['pkg/e2e/flow.spec.ts']`; AC-01.4: Given test:e2e script `vitest run` and only `pkg/e2e/flow.spec.ts`. Then the result is `[]`; AC-01.5: Given the AC-01.1 scripts and a verification command that contains the argument `e2e/flow.spec.ts`. Then the result is `[]`; AC-01.6: Given targetPackage `execution`, package.json `{}`, verification command `pnpm run test:unit`, and authored path `execution/foo.spec.mjs`. Then the result is `[]`; AC-01.7: Given the AC-01.1 scripts and the e2e path written with backslashes. Then the result is `['pkg/e2e/flow.spec.ts']`.
2. AC-02: A complete while a skipped pre-existing test still matches its parent bytes stays inside the attempt. Given `skippedTestPaths` and `readParentFile` on the executor input. Then the next prompt contains the unchanged sentence, the verification command does not run, and a later complete with that same sentence ends the attempt. Cases: AC-02.1: Given auditGate true, maxSourceEditIterations 1, skipped path `e2e/flow.spec.ts`, and readParentFile returns the worktree bytes. Then the second prompt contains `AUDIT_REQUIRED: Cannot complete until this pre-existing authored test path differs from the task parent. The passing command does not run it. Unchanged: e2e/flow.spec.ts`, the verification command count is 0, the continued complete writes no transcript, and the result is failed, evidence-failed, attempts 1; AC-02.2: Given that same path, a write_file that changes its bytes, and then complete. Then verification runs once and the task completes on attempt 1; AC-02.3: Given readParentFile returns null for that path. Then the prompt does not contain `Unchanged:` and verification runs; AC-02.4: Given skippedTestPaths is empty. Then the prompt does not contain `Unchanged:` and verification runs; AC-02.5: Given auditGate true, the skipped path is absent, and it is also an authored path. Then the prompt contains `Missing:` and does not contain `Unchanged:`; AC-02.6: Given a removed path still on disk and a skipped path that matches its parent. Then the prompt contains `Still on disk:` and does not contain `Unchanged:`; AC-02.7: Given skipped paths `e2e/a.spec.ts` then `e2e/b.spec.ts`, both matching their parent bytes. Then the sentence ends with `Unchanged: e2e/a.spec.ts, e2e/b.spec.ts`; AC-02.8: Given executeMinimalTask, package name `@fixture/pkg`, test script `vitest run`, test:e2e script `playwright test`, verification command `pnpm --filter @fixture/pkg test`, authored paths `pkg/src/page.spec.tsx` and `pkg/e2e/flow.spec.ts`, a worktree file `pkg/e2e/flow.spec.ts` of `same\n`, git ls-tree exiting 0 with one blob line for `pkg/e2e/flow.spec.ts`, and git cat-file blob returning those bytes. Then the second prompt contains `Unchanged: pkg/e2e/flow.spec.ts` and that Unchanged list does not contain `pkg/src/page.spec.tsx`; AC-02.9: Given the AC-02.8 fixture and git ls-tree exits 0 with empty stdout for `pkg/e2e/flow.spec.ts`. Then the prompt does not contain `Unchanged:` and verification runs; AC-02.10: Given the AC-02.8 fixture, git ls-tree exits 0 with one blob line for `pkg/e2e/flow.spec.ts`, git cat-file blob throws status 128, and git cat-file -e on that blob id exits 0. Then executeMinimalTask rejects that status 128 error, the task status is failed, and the verification command count is 0; AC-02.11: Given the AC-02.8 fixture and git ls-tree throws status 128 for `pkg/e2e/flow.spec.ts`. Then executeMinimalTask rejects that status 128 error, the task status is failed, and the verification command count is 0; AC-02.12: Given the AC-02.8 fixture, git ls-tree exits 0 with one blob line for `pkg/e2e/flow.spec.ts`, and git cat-file -e on that blob id exits 1. Then the prompt does not contain `Unchanged:` and verification runs.

## Failure defenses

- Returning `pkg/src/page.spec.tsx` from the mixed fixture is not a success.
- Returning a path that sits outside `targetPackage` is not a success.
- Returning a path twice is not a success.
- Treating a null `selectRunnableTests` result as every authored test path is not a success.
- Parsing a package script body to decide that a path ran is not a success.
- A dirty task tree whose skipped test still matches the parent is not a success.
- Replacing the unchanged sentence with the file-modified note after a write is not a success.
- Running verification before the skipped bytes differ is not a success.
- Failing the task because the parent blob is absent is not a success.
- Mapping a throw, a non-zero git exit, or an empty rev-parse result to a null parent is not a success.
- Running verification after a parent read that is not a confirmed missing path or a confirmed missing blob is not a success.
- Setting `acceptEmptyDelta` to false is not a success.
- Adding the proof to `execution/task-verification-plan.spec.mjs` or `execution/complete-while-missing.spec.mjs` is not a success.
- An execution file over 500 lines or 20480 bytes is not a success.

## Verification plan

- `execution/omitted-runnable-tests.spec.mjs` proves AC-01. Each title cites one `@ac AC-01` and one `@case`.
- `execution/unchanged-parent-test.spec.mjs` proves AC-02. AC-02.1 through AC-02.6 use the minimal-executor loop. AC-02.7 calls `unchangedSkippedTestSentence`. AC-02.8 through AC-02.12 call `executeMinimalTask`. AC-02.8 asserts the second governor prompt. AC-02.9 and AC-02.12 assert that verification runs. AC-02.10 and AC-02.11 assert that the git error propagates and verification does not run.
- `pnpm run test:unit` is the task command. `testing/deepen-execution.spec.mjs` already rejects an execution file over 500 lines or 20480 bytes.

## Unresolved questions

_None_

## Assumptions

- On 2026-12-16 at `3430394`, `execution/minimal-executor.ts` is 489 lines and 20047 bytes, `execution/task-executor.ts` is 454 lines and 18253 bytes, `execution/task-verification-plan.ts` is 448 lines and 16236 bytes, `execution/minimal-verification.ts` is 354 lines and 12190 bytes, and `execution/task-verification-plan.spec.mjs` is 20412 bytes. The presence hook has to stay inside the remaining room on `execution/minimal-executor.ts`.
- `execution/task-executor.ts` and `execution/task-verification-plan.ts` are bounded-planning files. This edit changes `boundedPlanningHash`. This spec does not requalify a canary.
- The chart-page command was `pnpm --filter @fitness-app/pwa-frontend test`, with test script `vitest run` and test:e2e script `playwright test`. The e2e file was an authored path and was not an argument of that command.
- One vertical slice and one task fit the ceilings: two acceptance criteria, seven authored paths, one delivery layer, complexity score 11.
