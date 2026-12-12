# Intent

Status: retired 2026-12-12 (implemented on `4f5c104`, with AC-01.2 and AC-02.3 on `74c3e24`). This file is no longer a `check-spec` goal.

## Goal

Reject task plans that assign implementation evidence to a test-only task without declaring an authorized implementation owner for the behavior being tested. The plan must make the implementation path, evidence test path, and execution dependency explicit before a worktree is created.

## Non-goals

- Automatically widening task or run authorization paths.
- Scanning source code for TypeScript interface implementors; `docs/specs/retired/plan-rejects-missing-implementors.md` owns that check.
- Changing frozen acceptance criteria or moving tests between files.
- Treating a passing test in an unauthorized source file as evidence.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- policy/product-quality-plan.ts
- policy/product-quality-plan.spec.mjs
- policy/contracts/quality-validation.ts
- policy/contracts/quality-ownership.spec.mjs
- policy/quality-planning.ts
- policy/quality-ownership.spec.mjs

## Invariants and constraints

- `ProductObligationsDocumentSchema` accepts an `implementationPaths` array of unique repository-relative paths for each row. For a code or behavior obligation it is required, nonempty, and includes at least one path that is not any of that obligation's test files and is not classified as a test by the existing `isTestFilePath`. `evidenceObligations` in `policy/product-quality-plan.ts` copies that array, never substitutes `[row.testFile]`, and validates each path against the run envelope. A missing field on a newly submitted code obligation fails with `INVALID_INPUT`, naming the obligation and `implementationPaths`; authorization reconstruction uses `AUTHORIZATION_INVALID`. Do not rewrite already stored or frozen runs.
- Keep `EvidenceObligationSchema.implementationPaths.min(1)` unchanged. An explicitly documentation-only owner may supply the documentation file itself as its implementation path; it must still be authorized and owned. A task is documentation-only only when its nonempty `deliveryLayers` contains exactly `documentation`; missing layers are not an exception.
- `validateAuthorizedQualityPlan` validates the quality record alone; the assembled plan is checked by `validateQualityPlan`/`validatePlanOwnership` before plan freeze. Extend the latter, and its plan-construction caller, to validate ownership with task `deliveryLayers`, authored write paths and transitive `dependsOn`. For each code obligation, each non-test implementation path must be covered by at least one task in the owning slice with a non-documentation delivery layer; the owning verification task must depend transitively on an owner of each implementation path unless it is that owner. Test paths must be covered by the obligation's owning task, or by a task in the owning slice for a slice-owned obligation.
- Coverage uses authored paths when nonempty, otherwise path prefixes, consistent with `taskAuthoredWritePaths`; all paths also remain within the run's allowed packages and prefixes. A broad task prefix does not turn a test file into a production implementation path.
- At the plan gate surface invalid ownership fails `TASK_PLAN_INVALID` with metadata `criterionId`, `obligationId`, `path` (null when no implementation path is declared), and `reason` from `MISSING_IMPLEMENTATION_PATH`, `TEST_ONLY_IMPLEMENTATION`, `MISSING_IMPLEMENTATION_OWNER`, `UNORDERED_IMPLEMENTATION_OWNER`, or `PATH_OUTSIDE_AUTHORIZATION`. Preserve existing contract validation for unrelated errors.
- Plan rejection is deterministic and occurs before worktree creation; diagnostics identify the criterion, obligation, and uncovered path.
- Never infer permission to edit from a test failure or expand `allowedPathPrefixes` automatically.

## Public contract impact

Product obligations for new code runs must declare real implementation paths; old documents missing them receive a migration error before a run starts. Previously frozen records remain readable and are not rewritten. Invalid newly assembled plans receive `TASK_PLAN_INVALID` with structured ownership details. Documentation obligations retain the existing nonempty-path schema.

## Acceptance criteria

1. AC-01: A test file is not an implementation owner. Given a code-behavior obligation whose sole implementation path is its browser test file and whose only owner is a test-only task with a package-wide prefix. Then plan validation fails `TASK_PLAN_INVALID` with `TEST_ONLY_IMPLEMENTATION`, criterion and obligation IDs before worktree creation. Cases: AC-01.1: the test-only UI obligation is rejected; AC-01.2: no worktree is created; AC-01.3: Given a newly submitted code obligation omitting `implementationPaths`. Then ingestion rejects it with the migration diagnostic and creates no run.
2. AC-02: Separate implementation and test tasks require authorization and ordering. Given an obligation with a production implementation path owned by one task and a test file owned by a second task in the same slice, with both paths in scope and a transitive dependency on the implementation task. Then validation accepts ownership and preserves both paths. Cases: AC-02.1: authorized dependent tasks pass; AC-02.2: Given the implementation path is outside the task or run scope. Then validation rejects it without expanding authorization; AC-02.3: Given both paths are authorized but the verification task has no dependency path to the implementation owner. Then validation rejects it with `UNORDERED_IMPLEMENTATION_OWNER`.
3. AC-03: Ownership and documentation have actionable outcomes. Given an obligation whose production implementation path is not covered by an implementation task in its owning slice. Then plan validation reports `MISSING_IMPLEMENTATION_OWNER`, criterion, obligation, and exact uncovered path without changing the plan. Cases: AC-03.1: the exact missing source path is reported; AC-03.2: Given a documentation-only task and a documentation obligation whose nonempty implementation path is the authorized documentation file. Then validation accepts it without requiring a production source path; AC-03.3: Given a product obligation with explicit source paths. Then ingestion preserves those paths rather than substituting the test file.

## Failure defenses

- A browser test task with no authorized implementation task must not be treated as a complete implementation plan.
- An implementation path outside the run envelope must not be made writable automatically.
- A test file in another task or directory must not discharge the frozen obligation.
- Documentation-only obligations must not be forced to invent production implementation paths.
- Plan validation must not create a worktree before reporting a missing owner.

## Verification plan

- Add fixture-based policy tests for missing implementation paths, a test-only owner, valid implementation/test tasks with a dependency, and paths outside task or run authorization.
- Add the sibling `03-plan-evidence-implementation-ownership.tasks.json` to `check-spec` and `shell start` via `--task-plan-file`. Its dependent contract and plan tasks replace implicit per-directory planning. No product-obligations file is needed for this host.
- Assert structured diagnostics identify criterion, obligation, and exact uncovered path.
- Preserve and run `policy/plan-implementors.spec.mjs` unchanged to distinguish declaration-level ownership from the existing source-implementor scan.
- Each new test title cites its exact `@ac AC-NN @case AC-NN.N` and asserts the resulting plan decision.
- `policy/contracts/quality-validation.ts` is in the bounded planning hash. Its change stales canary qualification; do not use `--skip-canary` or merge the canary worktree. Any requalification is a separate operator-controlled step.
- Run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Keep every touched file within the repository's 500-line and 20,480-byte ceilings.

## Unresolved questions

_None_

## Assumptions

- Documentation-only obligations are identified by their owning task's declared delivery layer; absent or mixed layers cannot use that exception.
- Existing task-scope validation remains authoritative; this change adds a requirement for complete ownership rather than widening permissions.
