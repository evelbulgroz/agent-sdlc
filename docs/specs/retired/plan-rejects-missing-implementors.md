# Intent

Status: retired 2026-12-08 (implemented on `2999275`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

`evaluatePolicyGate` rejects a plan, before any worktree is created, when an authored TypeScript file exports an interface and another file in that package casts to it or implements it outside the task path prefixes and outside the authored paths. The violation code is `PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES`. The listed paths are the sorted relative paths of those files. A parameter annotation that only names the interface is not a match.

Fitness-app run `2026-11-26-conditioning-delete-port-2` completed the query and archived-delete tasks. `delete-port-task` then failed verification because `load-analysis.spec.ts` and `src/test/fake-ports.ts` needed `deleteLog` and were outside the authorized paths. Containment was correct. The gate did not see those implementors at plan time. Port-3 folded the doubles into the port task and reached git approval as `14536f20`.

## Non-goals

- Do not widen `pathPrefixes` automatically to cover a discovered file.
- Do not edit `policy/task-planner/task-readiness.ts` or `policy/contracts/dag-schema.ts`.
- Do not match a bare parameter annotation such as `port: LogPort`.
- Do not match `as Ident` or `implements Ident` inside a comment, a string literal, a template quasi, or JSX text.
- Do not scan `node_modules`, `dist`, or `*.d.ts` files.
- Do not run this scan against the fitness-app repository. The proof uses a fixture package.
- Do not qualify the canary, and do not pass `--skip-canary`.
- Do not resume run `2026-11-26-conditioning-delete-port` or `2026-11-26-conditioning-delete-port-2`.

## Owning context

`policy/policy-gate.ts` in agent-sdlc.

## Touched surfaces

- policy/policy-gate.ts
- policy/errors.ts
- policy/plan-implementors.spec.mjs

## Invariants and constraints

- The scan runs only when a task has a non-empty `authoredPaths` array. A plan whose tasks omit `authoredPaths` does not scan. The test title `evaluatePolicyGate passes a valid 1-task plan` stays and still passes.
- For each authored `*.ts` file that contains `export interface Ident` on the masked text, the scan reads other `*.ts` and `*.tsx` files under that task's package directory. It skips the interface file, every `*.d.ts` file, and any path under `node_modules` or `dist`. A comment or string that only contains `export interface Ident` does not start a scan.
- Masking uses `typescript.createSourceFile` with `ScriptTarget.Latest`, `setParentNodes` true, and `ScriptKind.TSX` when the path ends in `.tsx`, otherwise `ScriptKind.TS`. For the source file and every node/token reached recursively by `getChildren(sourceFile)`, mask ranges from `getLeadingCommentRanges(text, node.pos)` and `getTrailingCommentRanges(text, node.end)`. Also mask `StringLiteral`, `NoSubstitutionTemplateLiteral`, the quasi nodes `TemplateHead`, `TemplateMiddle`, and `TemplateTail`, and `JsxText`. Replace each masked character with U+0020 and keep U+000A. Do not mask a template expression. A regular-expression literal is not masked. On the masked text, a match is one of the exact phrases `as unknown as Ident`, `as Ident`, and `implements Ident`, with single U+0020 spaces. The character before and after the phrase is absent or not `[A-Za-z0-9_$]`. `: Ident` does not match. An import binding does not match unless one of those three phrases remains after masking.
- A matching file that is an authored path, or that lies under one of the task `pathPrefixes`, is not a violation.
- When any matching file is outside those paths, `evaluatePolicyGate` throws `SdlcError` code `PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES`. `metadata.paths` is the sorted list of those relative paths, using forward slashes. The function does not create a worktree. Worktree creation remains behind `taskPlanFrozen`, and this throw happens before that freeze.
- `PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES` is added to `SDLC_ERROR_CODES` in `policy/errors.ts`. Existing codes stay. The constructor rejects a code that is not in that list, so the new code has to be listed or the throw cannot use it.
- `policy/policy-gate.ts` is in `FIXED_PLANNING_FILES`, so this edit changes `boundedPlanningHash`. Qualification is a later operator step. This spec does not perform it.
- `policy/policy-gate.spec.mjs` is 479 lines on 2026-11-28. This change does not add tests to that file. New tests live in `policy/plan-implementors.spec.mjs`. Each touched file stays at or under 500 lines and 20480 bytes.
- The package directory is the `targetPackage` path in the workspace map the gate already uses. The test passes `workspacePackages` and `rootDir` for the fixture. It does not call the gate on the agent-sdlc or fitness-app checkout.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. One in-process error code is added. Plans that omit `authoredPaths` keep today's gate result.

## Acceptance criteria

1. AC-01: An implementor outside the authorized paths fails the gate before a worktree exists. Given a fixture root, package directory `pkg`, authored file `pkg/src/port.ts` that contains `export interface LogPort`, task `authoredPaths` `['pkg/src/port.ts']`, and `pathPrefixes` `['pkg/src/port.ts']`. Then a sibling `pkg/src/fake-ports.ts` that contains `as unknown as LogPort` makes `evaluatePolicyGate` throw code `PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES` with `metadata.paths` equal to `['pkg/src/fake-ports.ts']`, and the fixture has no `worktree` directory. Cases: AC-01.1: the double cast is listed; AC-01.2: Given the sibling instead contains `const fake = {} as LogPort`. Then `metadata.paths` is `['pkg/src/fake-ports.ts']`; AC-01.3: Given the sibling is `pkg/src/memory.ts` and contains `class Memory implements LogPort`. Then `metadata.paths` is `['pkg/src/memory.ts']`; AC-01.4: Given both `pkg/src/memory.ts` and `pkg/src/fake-ports.ts` match. Then `metadata.paths` is `['pkg/src/fake-ports.ts', 'pkg/src/memory.ts']`; AC-01.5: Given `pkg/src/View.tsx` contains `const view = value as LogPort` and the prefix is only `pkg/src/port.ts`. Then `metadata.paths` is `['pkg/src/View.tsx']`; AC-01.6: Given the sibling contains a line comment whose text is as LogPort and also `const fake = {} as LogPort`. Then `metadata.paths` is `['pkg/src/fake-ports.ts']`; AC-01.7: Given the sibling contains a template expression that casts an empty object with as LogPort, and the template quasi does not contain LogPort. Then `metadata.paths` is `['pkg/src/fake-ports.ts']`.
2. AC-02: Files that are authorized, that only annotate a parameter, or that are excluded by path or by masking stay out of the violation. Given the AC-01 fixture and `pathPrefixes` `['pkg/src']`. Then `evaluatePolicyGate` returns `passed` true. Cases: AC-02.1: a cast under the prefix passes; AC-02.2: Given `pathPrefixes` `['pkg/src/port.ts']` and `pkg/src/caller.ts` contains `function take(port: LogPort)` and no cast and no `implements`. Then `passed` is true and `pkg/src/caller.ts` is not a violation path; AC-02.3: Given `pkg/src/types.d.ts` contains `as unknown as LogPort` and `pkg/node_modules/stub.ts` contains `as unknown as LogPort`. Then `passed` is true; AC-02.4: Given `pkg/src/notes.ts` has a line comment `// as unknown as LogPort`, a block comment `/* implements LogPort */`, a string `"as LogPort"`, and a no-substitution template whose text is implements LogPort, and `pkg/src/Label.tsx` has JSX text as LogPort, and neither file has a cast or implements clause outside those regions. Then `passed` is true and neither path is a violation path.

## Failure defenses

- Treating `function take(port: LogPort)` as an implementor is not a success.
- Matching `as LogPort` or `implements LogPort` inside a comment, a string literal, a template quasi, or JSX text is not a success.
- Creating a worktree, or widening `pathPrefixes` to include `pkg/src/fake-ports.ts`, is not a success.
- Scanning the fitness-app checkout, `node_modules`, `dist`, or a `*.d.ts` file is not a success.
- Running the scan for a task that omits `authoredPaths`, and failing `evaluatePolicyGate passes a valid 1-task plan`, is not a success.
- Returning the paths unsorted, or with backslashes, is not a success.
- Throwing `POLICY_VIOLATION` without listing `PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES` in `SDLC_ERROR_CODES` is not a success. The constructor rejects an unlisted code.
- Qualifying or skipping the canary in this change is not a success.

## Verification plan

- `policy/plan-implementors.spec.mjs` proves AC-01 and AC-02. Each new title cites one `@ac` and exactly one `@case`. The fixture root is a temporary directory, and the call passes `workspacePackages` for `pkg`.
- The task manifest is `docs/specs/retired/plan-rejects-missing-implementors.tasks.json`. Slice `reject-outside-implementors` owns AC-01 and AC-02. Task `fixture-package-implementors-task` is the fixture-package test task. It authors `policy/policy-gate.ts`, `policy/errors.ts`, and `policy/plan-implementors.spec.mjs`. That test creates a temporary root, writes package directory `pkg` under that root, and passes `workspacePackages` and `rootDir` for that root. It does not add `pkg` to the agent-sdlc checkout or the fitness-app checkout.
- `policy/policy-gate.spec.mjs` is run unchanged, including `evaluatePolicyGate passes a valid 1-task plan`.
- Exception to the package done bar: task `verificationCommand` stays `["pnpm", "run", "test:unit"]` because the manifest accepts one `pnpm run` script argv, this host has no `commandPolicy.repositoryScripts`, and execution allows that unfiltered argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a task argv, and this change does not add a host repository script.
- Canary qualification is not part of this verification. `policy/policy-gate.ts` is in `boundedPlanningHash`, so the next canary start needs a current qualification. This spec does not run that qualification.

## Unresolved questions

_None_

## Assumptions

- On 2026-11-28, `FIXED_PLANNING_FILES` in `policy/canary-planning-files.ts` includes `policy/policy-gate.ts`. `policy/errors.ts` is not in that list. Adding the error code alone does not change `boundedPlanningHash`. Editing the gate does.
- `SdlcError` throws `TypeError` when the code is not in `SDLC_ERROR_CODES`. `evaluatePolicyGate` already throws `SdlcError` through `reportViolation`.
- `createDetachedWorktree` requires `taskPlanFrozen`. `evaluatePolicyGate` runs from `createEvaluatePolicyGateNode` before the plan is frozen. A throw from the gate therefore creates no worktree. The unit test asserts the fixture has no `worktree` directory because the gate itself does not create one.
- The port-2 miss was `load-analysis.spec.ts` and `src/test/fake-ports.ts` outside the authorized prefixes. Those files are the kind of cast or class this scan looks for. A caller that only annotates a parameter is intentionally not a match, because that pattern matches every consumer.
- `policy/policy-gate.ts` is 321 lines and 9769 bytes. `policy/policy-gate.spec.mjs` is 479 lines and 13409 bytes. `policy/errors.ts` is 229 lines and 6141 bytes.
