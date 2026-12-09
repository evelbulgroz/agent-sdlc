# Intent

Status: retired 2026-12-08 (implemented on `585a448`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

`check-spec` and `shell start` refuse a complete draft whose packed spec-critic prompt exceeds the engine packing ceiling, before a run directory exists. The ceiling stays the one `buildPhasePrompt` already enforces. The engine authoring contract tells a host agent to split when that report does not fit, and the in-run specifier is told not to grow a draft past the same check.

Fitness-app run `2026-11-26-conditioning-session-deletion` passed completeness and then blocked in the same second with `INPUT_OVERSIZED`: 26296 bytes and 43 lines, against the 24576-byte and 1000-line ceiling, with zero model calls. The raw goal was 29013 bytes. `check-spec` today still reports that draft ready.

## Non-goals

- Do not raise `SPEC_PROMPT_MAX_BYTES`, `SPEC_PROMPT_MAX_LINES`, or `PLAN_DOCUMENT_MAX_BYTES`.
- Do not write the digits `24576` into `host/skill-templates/specification-workflow/SKILL.md` or `roles/defaults/protocol/specifier.md`.
- Do not change the specifier question rules, the allowlisted patch fields, or the rule that remediating a critic finding keeps the existing `AC-NN` ids.
- Do not load the host chat skill through `RoleRegistry`.
- Do not edit the fitness-app specification skill. That host follow-up is a separate spec.
- Do not qualify the canary, and do not pass `--skip-canary`.
- Do not resume run `2026-11-26-conditioning-session-deletion`.

## Owning context

`review/critic-prompt.ts` in agent-sdlc.

## Touched surfaces

- review/critic-prompt.ts
- review/spec-prompt-budget.spec.mjs
- cli/spec-prompt-start.ts
- cli/commands/maintenance.ts
- cli/shell-driver.ts
- cli/commands/start.ts
- cli/spec-prompt-budget.spec.mjs
- workflow/specification.ts
- workflow/spec-prompt-patch.spec.mjs
- host/skill-templates/specification-workflow/SKILL.md
- host/spec-authoring-contract.spec.mjs
- roles/defaults/protocol/specifier.md
- roles/role-executor.ts
- roles/spec-authoring-pointer.spec.mjs

## Invariants and constraints

- `SPEC_PROMPT_MAX_BYTES` and `SPEC_PROMPT_MAX_LINES` are exported from `review/critic-prompt.ts`. `buildPhasePrompt` uses those constants for the existing throw. The values are 24576 and 1000. The `INPUT_OVERSIZED` metadata gains `maxBytes` and `maxLines` from those constants. Existing metadata `byteCount` stays.
- `measureSpecPrompt` lives in `review/critic-prompt.ts`. It calls `buildPhasePrompt` with phase `spec`, `documentText` from `packSpecDocument(draft)`, `specSummary` from the draft goal, the draft acceptance criteria, and the `critic-reviewer` prompt policy loaded through `RoleRegistry` for the given root. When an obligations hash is passed, the call passes that hash and no other bytes of an obligations document. When the call returns, the result is `fits` true and the byte length and line length of that prompt. When the call throws `INPUT_OVERSIZED`, the result is `fits` false and the metadata counts. `maxBytes` and `maxLines` on the result are the exported constants.
- `checkSpecRun` calls `measureSpecPrompt` only when completeness is complete and acceptance-criteria quality is complete. It adds `specPromptPacking` to the result. When `fits` is false, `ready` is false. An incomplete draft omits `specPromptPacking` and keeps today's ready result. `check-spec` still creates no run and still does not contact the governor.
- `shellStart`, when `specPromptPacking.fits` is false, returns `ready` false and continuation `{ action: 'stop', reason: 'SPEC_PROMPT_OVERSIZED' }`, includes `specPromptPacking`, and does not invoke the start command. A ready-false result that is not a packing overflow still returns continuation reason `SPEC_INCOMPLETE`.
- The start command calls `assertSpecPromptFits` after the draft is complete and before `createRuntimeDirectory`. The guard throws `INPUT_OVERSIZED` with `metadata.byteCount`, `metadata.maxBytes`, `metadata.lineCount`, and `metadata.maxLines` when `fits` is false. `cli/shell-driver.ts` only replaces the existing ready-false branch with a call into `cli/spec-prompt-start.ts`.
- `validateProposalCompatibility` accepts an optional root directory and defaults it to the engine repository root. After the patch is applied, it calls `measureSpecPrompt` on the revised draft. When `fits` is false it throws `INPUT_OVERSIZED` and does not return the revised draft. `roles/role-executor.ts` passes `this.runtimeStore.rootDir` when that value is a non-empty string.
- The authoring contract paragraph tells the reader to run `check-spec` and to split before `shell start` when `specPromptPacking.fits` is false. It says the ceiling lives in the engine measure and that this file does not restate the byte count.
- `specifier.md` keeps the sentence that questions only target `completeness.missingFields`. The new sentence says a patch must leave the revised draft inside the check that `check-spec` reports as `specPromptPacking`.
- These files are outside `boundedPlanningHash`, `workflowHash`, and the implementer role hash. Qualification is not required and is not performed.
- Each touched file stays at or under 500 lines and 20480 bytes. On 2026-11-28, `cli/shell-driver.ts` is 491 lines and 17524 bytes, and `workflow/specification.ts` is 445 lines and 14245 bytes. `review/critic-prompt.spec.mjs` is not a touched surface. Its existing titles stay, including the test that expects `metadata.byteCount` 24577.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. `check-spec` gains a `specPromptPacking` object on an otherwise complete draft. `shell start` gains continuation reason `SPEC_PROMPT_OVERSIZED` for that overflow. The packing ceilings are unchanged.

## Acceptance criteria

1. AC-01: `measureSpecPrompt` uses the spec-critic pack and the exported ceiling. Given a complete draft whose goal is 30000 `s` characters, the engine root, and no obligations hash. Then `fits` is false, `byteCount` is greater than `maxBytes`, `maxBytes` equals `SPEC_PROMPT_MAX_BYTES`, and `maxLines` equals `SPEC_PROMPT_MAX_LINES`. Cases: AC-01.1: the 30000-character goal does not fit and both ceilings are the exported constants; AC-01.2: Given `completeSpecJson` from `testing/cli-test-support.ts` with its short goal `Ship the slice`. Then `fits` is true and `byteCount` is less than or equal to `maxBytes`.
2. AC-02: `check-spec` and `shell start` refuse that overflow before a run exists. Given a complete draft whose `measureSpecPrompt` result has `fits` false. Then `checkSpecRun` returns `ready` false and `specPromptPacking.fits` false, with `byteCount` greater than `maxBytes`, and `checkSpecExit` of that result is 2. Cases: AC-02.1: the oversized complete draft reports `fits` false and both counts; AC-02.2: Given `shellStart` is given a check-spec result with `ready` false and `specPromptPacking.fits` false through the injected engine caller. Then `continuation.action` is `stop` and `continuation.reason` is `SPEC_PROMPT_OVERSIZED` and the injected caller is not asked to start; AC-02.3: Given `assertSpecPromptFits` is called with the oversized draft and the engine root. Then it throws `INPUT_OVERSIZED` and `metadata.byteCount` is greater than `metadata.maxBytes`, and `cli/commands/start.ts` calls that guard before `createRuntimeDirectory`; AC-02.4: Given `shellStart` receives `ready` false, a missing goal, and no `specPromptPacking`. Then `continuation.reason` is `SPEC_INCOMPLETE`; AC-02.5: Given a draft whose goal is empty. Then `checkSpecRun` omits `specPromptPacking` and `ready` is false.
3. AC-03: A specifier patch that overflows the packed prompt is rejected. Given a fitting draft from `completeSpecJson` and a patch that sets `goal` to 30000 `s` characters. Then `validateProposalCompatibility` throws `INPUT_OVERSIZED` and the input draft goal is unchanged. Cases: AC-03.1: the throw code is `INPUT_OVERSIZED` and `metadata.byteCount` is greater than `metadata.maxBytes`; AC-03.2: Given a patch that sets `goal` to `Ship the slice today`. Then the call returns that revised goal and does not throw.
4. AC-04: The engine authoring contract tells the host to split when the packing report does not fit. Given `host/skill-templates/specification-workflow/SKILL.md` after this change. Then it tells the reader to run `check-spec` and to split before `shell start` when `specPromptPacking.fits` is false, and it says the ceiling is not restated in that file. Cases: AC-04.1: the template contains `specPromptPacking.fits` and `check-spec` and does not contain `24576`.
5. AC-05: The specifier prompt points at the same check and keeps its question rule. Given `roles/defaults/protocol/specifier.md` after this change. Then it says a patch must leave the revised draft inside the `specPromptPacking` check, and it still says questions only target `completeness.missingFields`. Cases: AC-05.1: the prompt contains `specPromptPacking` and `completeness.missingFields` and does not contain `24576`.
6. AC-06: The live specifier call measures with the run root. Given `roles/role-executor.ts` after this change. Then the `validateProposalCompatibility` call passes the runtime store `rootDir`. Cases: AC-06.1: the call expression passes `rootDir`.

## Failure defenses

- Returning `ready` true for a complete draft whose packed spec-critic prompt is over the ceiling is not a success.
- Using continuation reason `SPEC_INCOMPLETE` for that overflow is not a success.
- Creating a run directory before `assertSpecPromptFits` returns is not a success.
- Returning the revised draft from `validateProposalCompatibility` when `fits` is false is not a success.
- Writing `24576` into the skill template or `specifier.md` is not a success.
- Raising either exported ceiling, or leaving a second numeric ceiling in `buildPhasePrompt`, is not a success.
- Letting `cli/shell-driver.ts` or `workflow/specification.ts` exceed 500 lines or 20480 bytes is not a success.
- Editing the fitness-app specification skill in this change is not a success.

## Verification plan

- `review/spec-prompt-budget.spec.mjs` proves AC-01. `cli/spec-prompt-budget.spec.mjs` proves AC-02. `workflow/spec-prompt-patch.spec.mjs` proves AC-03. `host/spec-authoring-contract.spec.mjs` proves AC-04. `roles/spec-authoring-pointer.spec.mjs` proves AC-05 and AC-06.
- Each new test title cites one `@ac` and exactly one `@case`. Case ids in this spec are absent from those new files at draft time.
- `review/critic-prompt.spec.mjs` is run unchanged, including the test whose title contains `one byte over the packing ceiling`.
- `cli/commands/check-spec.spec.mjs` is run unchanged, including `check-spec does not contact the governor`.
- Exception to the package done bar: task `verificationCommand` stays `["pnpm", "run", "test:unit"]` because the manifest accepts one `pnpm run` script argv, this host has no `commandPolicy.repositoryScripts`, and execution allows that unfiltered argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a task argv, and this change does not add a host repository script.
- Canary qualification is not part of this verification.

## Unresolved questions

_None_

## Assumptions

- `buildPhasePrompt` already throws `INPUT_OVERSIZED` above 24576 bytes or 1000 lines. This spec names those limits once, as exported constants, and makes `check-spec` call that same function.
- `packSpecDocument` still drops assumptions and then the verification plan to chase its 20480-byte target, and it still emits the core when the core is larger. This spec does not change that function.
- The spec critic passes the `critic-reviewer` prompt policy and `packSpecDocument(draft)`. `measureSpecPrompt` uses those same inputs so the report matches the call that blocked the monolith.
- `cli/shell-driver.ts` is 491 lines and 17524 bytes on 2026-11-28. The new branch lives in `cli/spec-prompt-start.ts`. `workflow/specification.ts` is 445 lines and 14245 bytes. The new check there is a call, not a second packer.
- `roles/role-executor.ts` is the only caller of `validateProposalCompatibility`. `this.runtimeStore.rootDir` is optional. When it is missing, the function uses the engine repository root.
- A host agent reads the skill template only when its own skill tells it to. This spec updates the template. It does not change a copied host skill.
- None of the touched files are in `FIXED_PLANNING_FILES`. The implementer role hash is the role JSON, not `specifier.md`.
