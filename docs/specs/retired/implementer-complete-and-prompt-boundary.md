# Intent

Status: retired 2026-12-16 (implemented on `d15ceb0`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

The minimal executor ends an attempt on every `complete`, including one whose summary says the work is unfinished and whose authored files are still missing. The same prompt then recites the whole feature narrative and inlines every existing authored file, so the instruction the model sees last can be an old test it must not copy. The authoring contract tells an author not to put two tasks in one slice, and it does not say when a new slice is required. This spec changes those three mechanisms. It does not raise an attempt, path, score, or token ceiling.

## Goal

A `complete` while `checkMissingAuthoredFiles` or `checkRemainingRemovedPaths` returns a sentence stays inside the current attempt. The next prompt in that attempt contains that same sentence, and the verification command does not run. One such continuation is allowed for an unchanged sentence. The next `complete` with that same sentence ends the attempt the way a presence failure ends an attempt today. A tool call that changes the sentence, including clearing it, allows one new continuation. Creating the last missing file, or removing the last removed path, lets the following `complete` run verification.

The implementer prompt leads with the task boundary and repeats that boundary after the working set. The working set lists each authored path with its hash, or as missing, and does not include file text. `scopeSpecSummaryForTask` keeps the task header and the touched surfaces that are this task's authored or removed paths. Goal text and invariant paragraphs are not copied into the implementer prompt. Acceptance criteria, the citation rule, allowlisted commands, and `agentsMd` stay in the prompt.

The Task manifest section of `host/skill-templates/specification-workflow/SKILL.md` gains one paragraph after the five-slice paragraph. One vertical slice owns one behavior and the tests that prove it. A second behavior is a later slice with its own acceptance criteria. A case whose proving file is omitted by the slice verification command gets its own criterion on a slice whose command runs that file. A task that changes a pinned assertion lists that spec as an authored path. `check-spec` still uses the ceilings in `policy/README.md` and does not grow a new rejection for a task that is under those ceilings.

## Non-goals

- Do not raise `MINIMAL_MAX_ATTEMPTS`, `MINIMAL_TOOL_CALL_CAP`, `MINIMAL_ATTEMPT_WALL_MS`, `TASK_FEASIBILITY_LIMITS`, or the implementer `maxPromptTokens` or `maxCompletionTokens`.
- Do not edit `roles/defaults/protocol/implementer.md` or `roles/defaults/roles/implementer.json`.
- Do not change `feedbackAfterWrite` or `capResidue`.
- Do not change how a static coverage miss, a failed verification command, an evidence miss, an audit-digest challenge, a tool-call cap, or the attempt wall ends an attempt.
- Do not change `EXECUTOR_INLINE_BYTE_CAP` or the `read_file` page size.
- Do not edit `execution/task-executor.ts`, `workflow/nodes/execute-tasks.ts`, `execution/scored-evidence-files.ts`, or `execution/minimal-verification.ts`.
- Do not resume fitness-app run `2026-12-16-pwa-strength-e1rm-chart-selection`, and do not edit that spec.
- Do not edit `roles/defaults/protocol/specifier.md`. That prompt does not write a task manifest.
- Do not edit a host copy of the specification skill, including the fitness-app `.agents/skills/specification-workflow/SKILL.md`. Scaffold does not refresh a copy that already exists.
- Do not edit `host/vertical-slice-budget.spec.mjs` or `host/spec-authoring-contract.spec.mjs`.
- Do not change the five-slice paragraph, and do not make `check-spec` reject a task only because its behavior could have been two slices.
- Do not qualify a canary, and do not pass `--skip-canary`.

## Owning context

execution, plus the specification skill template in host.

## Touched surfaces

- execution/minimal-executor.ts
- execution/minimal-executor-helpers.ts
- execution/complete-while-missing.spec.mjs
- execution/minimal-checkpoint-evidence.spec.mjs
- execution/removed-paths.spec.mjs
- execution/evidence-failure-summary.spec.mjs
- execution/minimal-prompt.ts
- execution/task-scope.ts
- execution/prompt-task-boundary.spec.mjs
- execution/minimal-prompt.spec.mjs
- execution/task-scope.spec.mjs
- host/skill-templates/specification-workflow/SKILL.md
- host/task-slice-boundary.spec.mjs

## Invariants and constraints

- `MINIMAL_MAX_ATTEMPTS` stays 3. An explicit `maxSourceEditIterations` of 0 or 3 still throws before any model call. An explicit 1 or 2 still bounds the attempt loop.
- `checkMissingAuthoredFiles` still returns `AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: ` joined with the missing paths. `checkRemainingRemovedPaths` still returns `AUDIT_REQUIRED: Cannot complete until every removed path is absent. Still on disk: ` joined with the paths that remain.
- A continued `complete` writes no transcript and does not increment the attempt or the attempt tool-call count. The `complete` that ends the attempt still writes one `evidence-failed` transcript.
- `feedbackAfterWrite` still replaces only a leading `AUDIT_REQUIRED (candidateDigest=` challenge, and still rewrites only a leading `quality-gate failed` note. Every other string, including a missing-path sentence and a still-on-disk sentence, stays after a write.
- `capResidue` still drops prior feedback that starts with `AUDIT_REQUIRED`.
- `formatTaskScope` keeps the package-local sentence, the deletion list, the line-shift sentence, and the sibling-test sentence. `implementerSpecSummary` still inserts scored-evidence bullets immediately before `Package-local files may be inspected for prior art`.
- The first prompt line becomes `Implement the task in the worktree. Read, search, edit, and run the allowlisted pnpm command. Declare complete only when every file that must exist is on disk, every file that must be absent is absent, and the allowlisted command has passed.`
- With no authored paths, the boundary contains `Files that must exist: (none).` and omits both `Not on disk:` and `Files that must be absent:`. With no removed paths, it omits `Files that must be absent:`. When every authored path exists, `Not on disk:` is `(none).`
- After this change, `execution/minimal-executor.ts`, `execution/minimal-executor-helpers.ts`, `execution/minimal-prompt.ts`, and `execution/task-scope.ts` each stay at or under 500 lines and 20480 bytes. The presence decision may live in either executor file. It moves into `execution/minimal-executor-helpers.ts` when leaving it in `execution/minimal-executor.ts` would pass either ceiling.
- Insert the slice paragraph immediately after the five-slice paragraph in `## Task manifest`. The five-slice paragraph stays the first text after `owning `taskId`.` and stays byte-for-byte the paragraph `host/vertical-slice-budget.spec.mjs` already requires.
- The inserted paragraph is exactly: One vertical slice owns one behavior and the tests that prove it. A second behavior is a later slice in the same manifest with its own acceptance criteria. Do not split one behavior across two tasks in that slice. A case whose proving file is omitted by the slice verification command is its own criterion on a slice whose verification command runs that file. A task that changes an assertion an existing spec already pins lists that spec as an authored path. Stay inside the ceilings in `$AGENT_SDLC_PATH/policy/README.md`. Do not raise those ceilings. A task that passes `check-spec` under those ceilings can still be too wide to finish in one attempt.
- That paragraph does not contain `24576`. The Task manifest section still does not contain `24576`. `host/spec-authoring-contract.spec.mjs` still finds `24576` only in `## Implementation file size`.

## Public contract impact

None. No CLI flag, store schema, role limit, task-manifest field, or OpenAPI document changes. A presence failure still finishes as `status` `failed`, `failureReason` `evidence-failed`, with `evidenceSummary` set to the presence sentence. `check-spec` still accepts a task that is inside the ceilings in `policy/README.md`.

## Acceptance criteria

1. AC-01: A complete while a required path is missing or a removed path remains continues that attempt once for the same sentence. Given auditGate true and a scripted complete. Then the attempt number stays the same, the next prompt contains that presence sentence, the verification command is not run, and a later complete with the same sentence ends the attempt. Cases: AC-01.1: Given src/missing.ts is absent. Then the next prompt contains AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/missing.ts, the verification command is not run, and that continued complete writes no transcript; AC-01.2: Given the default attempt allowance and both src/missing.ts and src/missing.spec.ts stay absent across eight completes. Then the result is failed, evidence-failed, attempts 3, six model calls, three transcripts, and zero verification commands, and the same shape with maxSourceEditIterations 1 uses attempts 1 and two model calls, and with 2 uses attempts 2 and four model calls; AC-01.3: Given maxSourceEditIterations 1, a complete, a write of src/note.txt, and another complete, while src/missing.ts stays absent. Then governor call index 2 contains Missing: src/missing.ts, does not contain candidateDigest, does not contain Previous check reported an issue, src/note.txt is edited, and the result is failed, evidence-failed, attempts 1; AC-01.4: Given a complete while src/missing.ts is absent, then a write that creates src/missing.ts, then a complete. Then verification runs once and the task completes on attempt 1; AC-01.5: Given a removed path still on disk and six completes. Then the result is failed, evidence-failed, attempts 3, three transcripts, model call index 1 contains Still on disk, and the verification command is not run, and a delete of that path followed by complete finishes the task.
2. AC-02: The implementer prompt leads with the task boundary and omits file bodies and the feature narrative. Given authored paths, one of them missing, one removed path, and a spec summary that also names another package path. Then the prompt starts with the task boundary, the working set has hashes and a missing marker and no file text, and the scoped summary keeps only this task's surfaces. Cases: AC-02.1: Given a spec summary with a goal paragraph, an invariants paragraph, and touched surfaces inside and outside the task paths. Then the scoped text starts with ### Current Task Scope, keeps the package-local sentence, keeps a surface that is an authored path or a removed path, drops a surface that only matches pathPrefixes, and does not contain the goal paragraph or the invariants paragraph; AC-02.2: Given one existing authored file and one missing authored path. Then the working set contains expected_file_hash and totalLines for the existing file, contains File: plus that missing path plus (missing), and does not contain the existing file body; AC-02.3: Given task-a, authored path src/keep.ts missing, and removed path src/old.ts. Then the first prompt lines are the implement sentence from Invariants, Task: task-a, and ### Task boundary listing src/keep.ts under Files that must exist and under Not on disk and listing src/old.ts under Files that must be absent, and that same boundary is the last block when feedback is empty; AC-02.4: Given feedback is present. Then the task boundary block is immediately before the feedback block, and the working set before it contains no file body; AC-02.5: Given no authored paths and no removed paths. Then the boundary contains Files that must exist: (none). and does not contain Files that must be absent.
3. AC-03: The Task manifest section says when a behavior needs its own slice. Given `host/skill-templates/specification-workflow/SKILL.md` after this change. Then the paragraph after the five-slice paragraph is the inserted paragraph from Invariants, and the five-slice paragraph is unchanged. Cases: AC-03.1: the new paragraph contains one vertical slice owns one behavior and the tests that prove it, and contains a later slice in the same manifest with its own acceptance criteria; AC-03.2: the new paragraph contains Do not split one behavior across two tasks in that slice; AC-03.3: the new paragraph contains a case whose proving file is omitted by the slice verification command is its own criterion on a slice whose verification command runs that file; AC-03.4: the new paragraph contains lists that spec as an authored path, contains Stay inside the ceilings in `$AGENT_SDLC_PATH/policy/README.md`, contains Do not raise those ceilings, contains can still be too wide to finish in one attempt, the Task manifest section does not contain 24576, and the template stays at or under 500 lines and 20480 bytes.

## Failure defenses

- Treating every complete as a new attempt while a required file is still missing is not a success.
- Looping on complete until the attempt wall while the presence sentence stays the same is not a success.
- Running the verification command before every authored path exists and every removed path is absent is not a success.
- Replacing a missing-path sentence or a still-on-disk sentence with the file-modified note after a write is not a success.
- Writing an evidence-failed transcript for the one continued complete is not a success.
- Pasting an authored file body into the working set is not a success.
- Leaving goal text or invariant paragraphs in the scoped implementer summary is not a success.
- Raising an attempt, tool-call, wall, path, score, or token ceiling is not a success.
- Changing the static-miss or audit-digest tests in execution/minimal-checkpoint-evidence.spec.mjs is not a success.
- Letting any edited non-test file exceed 500 lines or 20480 bytes is not a success.
- Putting the new slice paragraph ahead of the five-slice paragraph is not a success.
- Editing `roles/defaults/protocol/specifier.md`, or a host copy of the specification skill, is not a success.
- Making `check-spec` reject a task that is inside the published ceilings is not a success.
- Writing `24576` into the Task manifest section is not a success.

## Verification plan

- `execution/complete-while-missing.spec.mjs` proves AC-01. Each case is its own `node:test` title citing `@ac AC-01` and `@case AC-01.N`, using `openLoop` from `testing/minimal-executor-fixtures.ts`.
- Update the missing-file budget test in `execution/minimal-checkpoint-evidence.spec.mjs` so model calls are twice the attempt count and transcripts stay one per ended attempt. Leave the static-miss tests and the audit-digest tests in that file unchanged.
- Update `execution/removed-paths.spec.mjs` so the still-present script has six completes. Attempts stay 3, transcripts stay 3, and call index 1 still matches Still on disk.
- Update the two keep-path tests in `execution/evidence-failure-summary.spec.mjs` to `maxSourceEditIterations` 1, and assert the post-write prompt and the terminal evidence failure on that single attempt.
- `execution/prompt-task-boundary.spec.mjs` proves AC-02 the same way, by calling `scopeSpecSummaryForTask`, `formatWorkingSetBlock`, and `promptBlocks`.
- Update `execution/task-scope.spec.mjs` so the touched-surface example names authored paths and expects the goal and invariants paragraphs to be absent. Keep its `@ac AC-06` navigability test.
- Update the `@ac AC-01 @case AC-01.3` working-set assertion in `execution/minimal-prompt.spec.mjs` so it still matches `expected_file_hash` and no longer matches the file body. Keep that title.
- `host/task-slice-boundary.spec.mjs` proves AC-03 by reading the skill template. Each case is its own `node:test` title citing `@ac AC-03` and `@case AC-03.N`. It asserts the five-slice paragraph is still the first text after `owning `taskId`.` and that the next paragraph is the inserted paragraph.
- Each task uses `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `.agents/sdlc-host.json` has `specDraftDir` `docs/specs/drafts` and does not declare `productEvidence`, so this goal has no obligations file.
- On 2026-12-16, `execution/minimal-executor.ts` is 466 lines and 19341 bytes, `execution/minimal-executor-helpers.ts` is 53 lines and 2847 bytes, `execution/minimal-prompt.ts` is 197 lines and 7027 bytes, `execution/task-scope.ts` is 149 lines and 5522 bytes, and `host/skill-templates/specification-workflow/SKILL.md` is 234 lines and 9309 bytes.
- `pnpm run test:unit` runs every `*.spec.mjs`, so the presence task updates the existing specs that pin one model call per missing-file complete.
- The two execution tasks both target `execution`, so the prompt task depends on the presence task. The skill task targets `host` and does not depend on them.
- `host/vertical-slice-budget.spec.mjs` reads the first paragraph after `owning `taskId`.` as the five-slice paragraph. A paragraph inserted before that text fails AC-01 of that existing spec.
- Fitness-app run `2026-12-16-pwa-strength-e1rm-chart-selection` is the incident that showed the early complete and the inlined working set. This spec does not continue that run.
