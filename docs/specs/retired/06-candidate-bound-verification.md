# Intent

Status: retired 2026-12-12 (implemented on `1ba5324`, with host coverage declared on `c32350d`). This file is no longer a `check-spec` goal.

## Goal

Ensure every verification result for an agent-sdlc candidate proves the exact candidate tree authorized for the run, including tracked modifications and untracked files. A clean base commit or an empty affected-package selection must never be treated as verification of a changed candidate.

## Non-goals

- Changing host quality thresholds, package test commands, or coverage floors.
- Staging files, creating commits, or mutating the operator's Git index to make a verifier detect candidate changes.
- Changing Git approval or authorization requirements.
- Replacing host-specific verification commands with engine knowledge of a particular repository.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- execution/candidate-inventory.ts
- execution/candidate-inventory.spec.mjs
- testing/candidate-verification-fixture.ts
- testing/task-quality-fixture.ts
- testing/real-graph-fixture.ts
- testing/qualification/coverage-scenarios.spec.mjs
- testing/cli-test-support.ts
- testing/recovery-fixtures.ts
- testing/crash-fixture-runner.mjs
- scripts/run-invariants.spec.mjs
- host/host-profile.ts
- host/verify-config.ts
- host/verify-runner.ts
- host/verify-runner.spec.mjs
- host/candidate-coverage.ts
- host/candidate-verify.spec.mjs
- host/README.md
- policy/authorization.ts
- policy/contracts/run-authorization-schema.ts
- policy/candidate-workspace.spec.mjs
- persistence/generation-records.ts
- persistence/generation-records.spec.mjs
- persistence/atomic-orchestration.spec.mjs
- review/verifier.ts
- review/candidate-verifier.spec.mjs
- review/verifier.spec.mjs
- review/verifier-preparation.spec.mjs
- workflow/preflight-gate.ts
- workflow/candidate-preflight-failure.ts
- workflow/candidate-preflight.spec.mjs
- workflow/preflight-install-failure.spec.mjs
- workflow/preflight-gate.spec.mjs
- workflow/preflight-invalidated-final.spec.mjs
- workflow/quality-correction-runner.spec.mjs
- workflow/quality-correction-failure.ts
- workflow/quality-interrupt.ts
- workflow/corrected-final-checkpoint.ts
- workflow/graph.spec.mjs
- workflow/graph.ts
- workflow/graph-qa-advisory.spec.mjs
- workflow/graph-slice2.spec.mjs
- workflow/graph-slice3.spec.mjs
- workflow/graph-slice4.spec.mjs
- workflow/recovery-execution-boundaries.spec.mjs
- workflow/recovery-delivery-boundaries.spec.mjs
- workflow/nodes/authorization.ts
- workflow/nodes/workspace.ts
- workflow/nodes/reconcile.ts
- workflow/recovered-branch.ts
- cli/status-integration-failure.ts
- cli/status-integration-failure.spec.mjs
- cli/status-document.ts
- cli/run-context.ts
- cli/hitl.ts
- cli/commands/authorize.ts
- cli/commands/authorize.spec.mjs
- cli/commands/pr.spec.mjs
- cli/commands/resume.ts
- cli/commands/run-lifecycle.ts
- cli/authorization-host-root.spec.mjs
- cli/progress-sink.spec.mjs

## Invariants and constraints

- Keep `PreflightBindingRecord.targetTreeSha` as the existing 40-hex Git tree identity. Before invoking the host verifier, compare the actual isolated candidate worktree against that tree with a temporary private Git index, including tracked edits, deletions and nonignored untracked files. Use `captureTaskDelta`'s private-index pattern; never modify the operator index. The resulting tree must equal the already authorized `targetTreeSha`; a changed, missing, or conflicting snapshot fails before verification. When the same path has incompatible staged and unstaged contents, fail closed rather than silently choosing one. Ignored files remain governed by the existing generated-output/preparation policy.
- Derive changed paths by comparing the authorized base tree to that exact candidate tree, including adds, modifications, deletions and both sides of renames. Resolve each path against the frozen workspace package map; an out-of-scope or unmapped changed path fails closed rather than disappearing from the inventory. Do not infer package coverage solely from Git HEAD or command exit status.
- Add an explicit host verify coverage declaration: `coverage.mode: "all"` means the configured command verifies every validated package; `coverage.mode: "reported"` requires the verifier result JSON to carry `candidateTreeSha` and `validatedPackages`. In reported mode both fields are mandatory and must exactly match the authorized tree and cover every changed validated package. Normalize package IDs against the frozen workspace; unknown or duplicate IDs fail closed. No coverage declaration on a changed candidate fails closed rather than assuming a zero-exit command covered it. Existing unchanged-candidate and committed-tree behavior remains unchanged.
- New authorizations with declared coverage freeze the discovered workspace package map and coverage policy into the approved plan policy hash and persist both with the authorization. Legacy authorizations without a frozen map fail closed for changed candidates until reauthorized; authorizations without coverage retain their existing hash inputs.
- Every changed validated package in the candidate inventory is either verified or causes a fail-closed result with an actionable diagnostic.
- Verification does not mutate the operator's index, create a commit, or widen the authorized path set.
- A success or canonical preflight result identifies the candidate tree and validated package set. In `all` mode the engine records the frozen validated package set and its own observed tree identity; in `reported` mode it records the validated host fields after checking them. The worktree tree is checked again after the verifier; a changed tree invalidates the result.
- On a missing/mismatched identity, unknown/empty coverage, or an unverified changed package, keep `PREFLIGHT_FAILED` and add closed metadata `candidateVerification: { reason, candidateTreeSha, unverifiedPaths }`, with `reason` one of `CANDIDATE_MISMATCH`, `CANDIDATE_IDENTITY_MISSING`, `PACKAGE_COVERAGE_MISSING`, `UNVERIFIED_PATH`, or `CANDIDATE_CHANGED`. `unverifiedPaths` is a sorted, deduplicated array of repository-relative paths; use an empty array when no path can be attributed. Never promote or persist a canonical pass on these failures.
- Preserve existing quality policy, verification commands, repair ceilings, and candidate isolation.
- Resolve authorization, workspace discovery, Git base and branch collisions against the selected host root. For a fresh integration checkout, create the authorized branch there rather than in the initial worktree; recovery may reuse a branch recorded by the run only if it still points at the authorized base and Git permits checkout.
- Adapt the existing verifier and preflight regression fixtures listed above to use real temporary Git repositories, actual base commits and candidate tree IDs, and explicit coverage declarations when the candidate changes. Use a private index for candidate capture and keep synthetic fixture history confined to the test-owned temporary repository. Do not rely on fabricated SHAs or bypass tree validation. Change fixture setup and expected IDs as needed, but preserve every existing behavioral assertion, including missing-install retry, quality-checkpoint and committed-tree behavior. Keep the 500-line `review/verifier.spec.mjs` and near-byte-ceiling `workflow/preflight-gate.spec.mjs` and `workflow/quality-correction-runner.spec.mjs` within both repository limits by extracting shared fixture setup into `testing/candidate-verification-fixture.ts`; add new assertions to separate test files.

## Public contract impact

Add host verify coverage declaration, candidate identity and validated-package evidence. Existing commands do not change, but a host must declare coverage before a changed candidate can pass; reported mode also requires identity and package fields. Legacy bindings remain readable; no existing binding hash is rewritten.

## Acceptance criteria

1. AC-01: Verification evaluates the complete authorized candidate. Given a candidate based on commit B whose authorized Git tree was created with a private index from a tracked edit and an untracked source file in a validated package. Then both paths occur in the base-to-candidate inventory, the worktree matches that tree before and after the command, and the result binds that tree and package without changing the operator index. Cases: AC-01.1: the tracked edit is included; AC-01.2: the untracked source file is included; AC-01.3: the result reports the matching tree and package; AC-01.4: Given staged and unstaged versions of one path differ. Then verification fails before invoking the command and leaves the index unchanged.
2. AC-02: An empty package selection cannot pass a changed candidate. Given reported coverage with a changed source path under a validated package and an empty `validatedPackages` array. Then verification fails with `PREFLIGHT_FAILED`, `candidateVerification.reason` `UNVERIFIED_PATH`, the candidate tree and the unverified path, and does not project canonical success. Cases: AC-02.1: the changed package cannot be skipped; AC-02.2: the failure identifies the path and candidate.
3. AC-03: Reported verification is bound to the inspected candidate. Given a reported-coverage verifier result whose `candidateTreeSha` differs from the authorized tree or is absent. Then verification fails and cannot satisfy the gate. Cases: AC-03.1: a mismatched identity is rejected; AC-03.2: a missing identity is rejected; AC-03.3: Given the verifier changes candidate source after the initial tree check. Then its result is rejected as `CANDIDATE_CHANGED`.

## Failure defenses

- A committed-only diff that omits an untracked or unstaged candidate file is not a valid candidate inventory.
- A successful verifier that selected zero packages despite changed validated-package paths is not a success.
- A verifier result for the base commit or another candidate cannot satisfy the authorized candidate's gate.
- Staging, committing, or mutating the operator's index to manufacture verification evidence is not a success.
- Do not weaken existing quality, coverage, architecture, or test assertions.

## Verification plan

- Add focused tests for candidate inventories containing tracked, staged, unstaged, and untracked files, and assert the resulting package set and candidate identity.
- Add gate tests for empty package resolution, mismatched candidate identity, and absent identity; assert that none can produce a passing or canonical result.
- Test both coverage modes, missing declarations, renames/deletions, candidate mutation, ignored generated output, and staged/unstaged conflict; test host and binding boundaries as well as status metadata.
- Run the existing verifier, preparation, missing-install, preflight-gate, invalidated-final, quality-correction and graph regression files after converting their affected fixtures. Confirm the preflight missing-install test still observes verifier, install, verifier in order and does not lose its existing assertions.
- Pass the sibling `06-candidate-bound-verification.tasks.json` with `--task-plan-file`. Its dependent tasks own distinct stages; this host has no product-obligations file.
- Exercise the existing isolated candidate verification path and its status projection using the exact candidate hash.
- Run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Keep every touched file within the repository's 500-line and 20,480-byte ceilings.

## Unresolved questions

_None_

## Assumptions

- Hosts continue to own package-specific verification commands and quality thresholds.
- The engine can derive the candidate file inventory from its authorized snapshot and patch artifacts without changing the operator's Git index.
- This spec complements, and does not replace, host-side fixes to verification scripts that intentionally ignore uncommitted changes.
