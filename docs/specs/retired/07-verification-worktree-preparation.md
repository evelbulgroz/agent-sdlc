# Intent

Status: retired 2026-12-12 (implemented on `1ba5324`). This file is no longer a `check-spec` goal.

## Goal

Make isolated verification reproducible when a host requires generated, local-only test configuration or other prerequisites. Run preparation only from host-declared, authorization-bound policy inside the candidate worktree, and fail before verification if preparation fails.

## Non-goals

- Hardcoding fitness-app paths, service names, or `setup:security-config` into the engine.
- Copying credentials or ignored configuration from the host checkout into a run worktree.
- Relaxing command policy, path containment, or run authorization.
- Changing existing `verificationPreparation.builds` behavior or its ordering.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- host/verification-preparation-schema.ts
- host/verification-preparation.ts
- host/verification-prerequisites.spec.mjs
- execution/verification-preparation.ts
- execution/isolated-prerequisites.ts
- execution/isolated-prerequisites.spec.mjs
- execution/prerequisite-preparation.ts
- execution/prerequisite-preparation.spec.mjs
- execution/preparation-worktree-snapshot.ts
- execution/preparation-worktree-snapshot.spec.mjs
- execution/prerequisite-candidate-view.ts
- execution/prerequisite-candidate-view.spec.mjs
- execution/prerequisite-syscall-filter.ts
- execution/prerequisite-syscall-filter.spec.mjs
- execution/prerequisite-output-validation.ts
- execution/prerequisite-output-validation.spec.mjs
- execution/prerequisite-syscall-audit.ts
- execution/prerequisite-syscall-audit.spec.mjs
- review/verifier.ts
- review/verification-prerequisites.spec.mjs
- workflow/preflight-gate.ts
- workflow/preflight-prerequisites.spec.mjs

## Invariants and constraints

- Add optional `verificationPreparation.prerequisites` inside the existing strict object, alongside required `builds`. Each strict prerequisite has `id`, `targetPackages`, `packagePath`, `argv`, `outputPathPrefixes`, `requiredOutputs`, `runtimePaths`, `dependencyPaths`, and optional `dependsOn`. `runtimePaths` is the explicit nonempty list of absolute host toolchain paths mounted read-only at the same sandbox paths; `dependencyPaths` is the explicit list of repository-relative candidate dependency directories mounted read-only. Other paths are clean repository-relative paths, with outputs relative to `packagePath`. Required outputs must be inside an output prefix. Validate argv with the existing `validateCommandAllowlist` and resolved host command policy before execution. IDs are unique across both lists.
- Select prerequisites by target package, including dependencies. Selected builds run first in their existing topological order, then selected prerequisites in deterministic dependency order (ties by ID). A prerequisite may depend on builds or prerequisites; a build cannot depend on a prerequisite. Reject missing dependencies, cycles, and invalid cross-kind dependencies at profile validation. Empty or absent `prerequisites` leaves existing build selection and execution unchanged.
- Include normalized prerequisites and their ordering in the authorization policy hash and frozen selection hash. Preserve the exact existing normalized hash inputs and selection for a profile without prerequisites or with an empty list; policy drift requires reauthorization.
- Run each prerequisite under Linux `bwrap` with new user, PID, IPC, UTS and network namespaces; expose the candidate worktree and only the explicitly needed runtime/toolchain and dependency paths as read-only binds, with declared output directories as the only writable binds. Use a private temporary directory for `/tmp`, a minimal explicit environment, and no host home, host checkout, host Git administrative directory or credentials. Reject symlinks and hard links that would let an output escape the worktree. Fail before spawning the prerequisite if isolation, required mounts or namespace creation are unavailable; never fall back to unsandboxed execution. Existing builds are not moved into this new sandbox.
- Bind the normalized runtime and dependency closure into both policy and selection hashes. Reject runtime paths containing traversal or overlapping the host checkout, host home, Git administration, or transient/private OS paths; reject dependency paths escaping the worktree or containing external symlinks. Build the read-only candidate view from tracked and nonignored candidate files, excluding Git administrative and credential paths; ignored dependency directories are exposed only when explicitly declared. The host must declare every toolchain and dependency path the command needs.
- Preserve file-toolchain symlinks only when their sandbox targets are explicitly covered by the runtime closure. Set `COREPACK_HOME=/workspace/.corepack` and disable Corepack network access; hosts using Corepack must explicitly declare a candidate `.corepack` dependency directory containing the required package-manager distribution.
- Require `strace` syscall auditing in addition to bubblewrap. A denied file-write attempt fails preparation even if the command catches the error; audit file and descriptor writes, including attempts through read-only file descriptors. Apply a seccomp filter blocking unauditable kernel AIO and io_uring interfaces, and fail closed for unsupported ABIs or other write mechanisms the audit cannot observe. Missing auditing or incomplete trace collection fails closed. Trace output is never written to run artifacts. Declared output prefixes name directories; populate private empty output mounts during execution and copy only validated outputs back to the candidate after success.
- Prerequisite outputs must exist after a zero exit and be contained by a declared output prefix. Reject missing outputs, external symlinks, candidate-source mutation and undeclared worktree outputs. Snapshot the whole candidate worktree before and after each prerequisite, including ignored files except already-declared outputs, rather than only package roots. Check output symlink containment after execution as well. A failed step never invokes verification.
- Re-run selected prerequisites in their fixed order on resume; each host-declared command must be idempotent. Cleanup private temporary paths and terminate sandbox descendants on completion, failure or timeout. Do not retain raw prerequisite stdout/stderr or generated secret-bearing files in run artifacts.
- Preparation failure is surfaced as verification preparation failure and cannot be reported as a successful package test or canonical preflight.
- Do not persist secrets, copy host credentials, or add secret-bearing paths to run artifacts.

## Public contract impact

Add optional `verificationPreparation.prerequisites`; normalized policy and frozen selection are authorization-bound. Existing builds-only hashes and behavior remain unchanged. A missing or unusable sandbox is an explicit preparation failure, not a fallback.

## Acceptance criteria

1. AC-01: Declared prerequisites run after builds and before verification. Given an authorized host profile with a selected build and a prerequisite depending on it that generates a local test fixture. Then the build runs first, the prerequisite runs in the isolated candidate worktree, and verification runs only after success is bound to the policy hash. Cases: AC-01.1: build, prerequisite and verifier run in that order; AC-01.2: generated output is present only under the candidate worktree; AC-01.3: Given no prerequisites. Then builds-only policy and selection hashes remain byte-for-byte unchanged.
2. AC-02: Preparation cannot escape its declared worktree scope. Given an isolated step that attempts an undeclared write or an output symlink outside the worktree. Then preparation fails and does not invoke verification. Cases: AC-02.1: undeclared output is rejected; AC-02.2: an external symlink is rejected; AC-02.3: Given the prerequisite policy changes after authorization. Then reauthorization is required before execution; AC-02.4: Given sandbox setup is unavailable. Then preparation fails without executing the step unsandboxed.
3. AC-03: Preparation failure is explicit and fail-closed. Given a declared step that exits nonzero or fails to create a required output. Then the run records a preparation failure identifying the step and, when applicable, the missing output, without projecting verification success. Cases: AC-03.1: nonzero exit blocks verification; AC-03.2: missing output blocks verification.

## Failure defenses

- A verifier that depends on local setup from another checkout must not run successfully by accident.
- Copying credential-bearing files from the host checkout is not a preparation strategy.
- An output outside declared paths or an external symlink must not be accepted as a generated fixture.
- Retrying or resuming must not silently execute a changed preparation policy under an old authorization.
- A failed preparation must not be reclassified as a product test failure or success.

## Verification plan

- Add fixture-based host-profile and execution tests for a generated local test fixture, declared output containment, external symlinks, policy-hash drift, and nonzero/missing-output failures.
- Exercise the real sandbox where available, including attempted outside reads/writes, caught descriptor-write errors and a symlink escape; separately simulate unavailable namespaces and assert no unsandboxed process starts. Do not silently skip a failed isolation assertion.
- Keep orchestration in helper modules rather than growing the near-ceiling `workflow/preflight-gate.ts`; use the sibling `07-verification-worktree-preparation.tasks.json` through `--task-plan-file`. No product-obligations file is needed for this host.
- Preserve all existing `verificationPreparation.builds` tests and verify hosts without the new declaration retain current behavior.
- Each new test title cites its exact `@ac AC-NN @case AC-NN.N` and asserts ordering, containment, or failure state.
- Run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Keep every touched file within the repository's 500-line and 20,480-byte ceilings.

## Unresolved questions

_None_

## Assumptions

- The host profile remains the only source of verification setup policy; the engine does not infer required local configuration from package names or filesystem contents.
- The operator supplies usable Linux bubblewrap and strace installations and permits unprivileged user namespaces and tracing; otherwise the new feature is unavailable and fails closed.
