# Intent

Status: retired 2026-12-27 (implemented on `47fff85`). This file is no longer a `check-spec` goal. Not delivered: AC-01.1 (the acceptance runner gets no prepared mounts and still rejects `pretest` registrations), AC-01.4 (no test for a 30-300 s check with mounts), and AC-03 (no second-execution isolation test for `writablePaths`). A preparation failure during preflight is stored as a plain preflight FAIL.

## Goal

The pinned Codex route cannot run a check or an acceptance command that needs installed packages, workspace build outputs, or `bash`. On 2026-12-27 the fitness-app run `2026-12-27-01-assessment-contribution-modality` (task `derive-modality`, check `unit` = `pnpm --filter @fitness-app/assessment-service run test`) stopped as `FAILED` with `PINNED_CHECK_BASELINE_FAILED`. The base-snapshot probe returned exit code 1 with `sh: 1: bash: not found` and `Local package.json exists, but node_modules missing`. The package `pretest` runs `bash ../../../tools/clean-security-config-js.sh`, then `test:unit` runs `vitest` from `node_modules`, then `test:integration`. The `assessment-unit` evidence command spawns the same `vitest`.

Cause, four independent gaps:

1. The pinned route has no worktree at all (`configured()` in `workflow/pinned-codex-workflow.ts` refuses a run with `snapshot.worktreePath`), so there is no `node_modules` and nothing to hydrate or build in. The only tree with installed dependencies is the operator's primary checkout (`runtime.rootDir`).
2. Check sandboxes mount a git snapshot (`writePinnedCheckSnapshot`: tracked blobs only, no symlinks, no ignored files), so build outputs never reach them. `runIsolatedPrerequisite` deletes its private view in a `finally` block, so there is no surviving view to mount.
3. `pinnedPreflightPlan` (`workflow/pinned-preflight-plan.ts`) denies with `PINNED_PREFLIGHT_PLAN_UNAVAILABLE` when `selectPreparationPlan(...).steps` is non-empty, so a host that declares builds cannot reach the preflight runner.
4. Every pinned runner caps a command at 30 s (`MAX_TIMEOUT_MS` in `workflow/pinned-linux-runners.ts`, `CHECK_TIMEOUT_CAP_MS` in `workflow/pinned-task-verification.ts`, `AbortSignal.timeout(30_000)` in `workflow/pinned-named-check.ts`).

Make the pinned Linux runners consume the existing `verificationPreparation` declarations. On a host that declares preparation, the host installs and builds in its primary checkout before the run (the engine runs no builds on this route). A private dependency view of the declared `dependencyPaths` is copied from that checkout per execution and kept until that execution ends, and the view plus `runtimePaths` are mounted read-only into the check, verification, acceptance and preflight sandboxes. A candidate that changes a dependency manifest or a declared build's package is denied, because the primary checkout's installs and `dist/` would not match it. Isolation, authorization binding and reauthorization come from existing machinery, not a new declaration format.

### Background for the implementer

- **Why this blocks the host.** The fitness-app host (`evelbulgroz/fitness-app`) wants to run its real specs on the Codex route (`--implementation-route codex-cli`). The hosted canary passed only because it was made dependency-free. The first real run halted at the base-snapshot probe before any Codex segment was spent.
- **Reproduce.** `pretest` is `bash ../../../tools/clean-security-config-js.sh && pnpm run check:application-boundary`; `test:unit` is `cross-env NODE_ENV=test vitest run --config vitest.config.ts`. `cross-env` and the pnpm shims need `/usr/bin/env`; the script needs `bash`, `find`, `rm`, and exits 0 when `security-config` is absent. Mounting `bash` alone does not pass; `node_modules` is also needed.
- **Host layout.** pnpm 9.15.9 with `node-linker=isolated`. `apps/services/assessment/node_modules` is about 304 MB of symlinks into root `node_modules/.pnpm` (about 1.1 GB). Workspace dependencies are symlinks to `packages/<pkg>`; their gitignored `dist/` comes from the host's `verificationPreparation.builds`. Those `dist` directories are only in the view if the host lists them in `dependencyPaths`. Vite writes `node_modules/.vite` and `node_modules/.vite-temp`, and `vitest.config.ts` resolves aliases through `require.resolve` into `node_modules`. The `assessment-unit` acceptance script (`node scripts/product-unit-evidence.mjs {reportPath}`) spawns `node_modules/vitest/vitest.mjs`.
- **Pnpm distribution.** The host supplies pnpm through the launcher's `pnpmDirectory` option. The sandbox sets `pnpm_config_verify_deps_before_run=false` and `npm_config_offline=true`; prove in the fixture that `pnpm --filter` resolves offline once `node_modules` exists.
- **Engine behavior the host hit** (not part of this change): the native launcher runs TypeScript sources with `--experimental-strip-types`; the pinned runner pre-creates the report file at `/report/result`, so an evidence script opening it with `wx` fails with `EEXIST` and the engine reports only `invalid-evidence`.
- **Done when** the fitness-app host can declare a prerequisite for `apps/services/assessment` (`runtimePaths` for `/usr/bin` and the node toolchain, `dependencyPaths` for `node_modules` and each workspace `dist`) so that the base-snapshot probe of the pinned check above, `pretest` then `test:unit` then `test:integration`, passes within the new cap and the run reaches its first Codex segment. The host declaration and re-run happen in fitness-app, not here.

## Non-goals

- No new host-profile block and no profile schema version bump. A host with no `verificationPreparation`, or with empty `prerequisites`, keeps today's pinned mounts, hashes, 30 s cap and behavior.
- No engine-run `pnpm install`, build, or network inside the Codex-facing sandbox. Package lifecycle scripts that belong to a declared check (such as `pretest`) do run there, with the existing flags.
- Do not relax the isolation flags in `workflow/pinned-linux-runners.ts` (user, PID, net, IPC, UTS namespaces, `--disable-userns`, `--cap-drop ALL`, `--clearenv`, read-only root).
- Do not change API-route behavior or hashes, or the `verificationPreparation` schema except the optional `writablePaths` field (AC-03).
- No mount-only prerequisite form. A prerequisite still requires `argv`, `outputPathPrefixes` and `requiredOutputs`; a host that only needs mounts declares a cheap real step.
- Do not mount `$HOME`, an undeclared `PATH` directory, or any undeclared path. This lifts the retired spec 02 non-goal only through declared paths.
- Do not raise the 30 s preflight admission cap (`pinned-preflight.ts`, `pinned-canonical-preflight.ts`).
- Do not edit fitness-app.

## Owning context

workflow

## Touched surfaces

- workflow/pinned-linux-runners.ts
- workflow/pinned-prerequisite-mounts.ts
- workflow/pinned-codex-workflow.ts
- workflow/pinned-task-verification.ts
- workflow/pinned-named-check.ts
- workflow/pinned-task-acceptance.ts
- workflow/pinned-preflight-plan.ts
- workflow/pinned-preflight-plan.spec.mjs
- execution/prerequisite-candidate-view.ts
- execution/prerequisite-preparation.ts
- execution/prerequisite-mount-view.spec.mjs
- host/verification-preparation.ts
- host/verification-preparation-schema.ts
- host/verification-preparation-schema.spec.mjs
- workflow/pinned-manifest-guard.ts
- workflow/pinned-manifest-guard.spec.mjs
- host/verification-preparation.md
- cli/native-codex.ts
- workflow/pinned-prerequisite-mounts.spec.mjs
- testing/pinned-prerequisite-fixture.spec.mjs
- host/implementation-routes.md

## Invariants and constraints

- **Dependency source.** The primary checkout `runtime.rootDir`, as installed and built by the host. The engine does not hydrate, install or build on this route and opens no worktree. A host's `prerequisites[]` entry is still schema-valid with its `argv`, outputs and `runtimePaths`, but the pinned route only reads its `targetPackages`, `runtimePaths`, `dependencyPaths`, `writablePaths` and the selected builds' `packagePath`; it does not execute `argv`.
- **Reuse.** Selection and ordering come from `selectPreparationPlan(profile.verificationPreparation, [task.targetPackage])`. The view is copied with the same rules as `populatePrerequisiteCandidateView`: relative contained symlinks only, private names (including `.npmrc`) skipped, secret paths rejected, change-while-copying detection. A new `dependenciesOnly` option skips the tracked-file copy, since the snapshot already supplies source.
- **View lifetime.** A new function in `execution/prerequisite-preparation.ts` builds a mount-ready view per pinned execution and returns a disposer; the caller removes the view after the sandbox exits, on success, failure or abort. A view is never shared across executions and never mounted partially. `runIsolatedPrerequisite` is not used.
- **Where it runs.** Before each pinned check, verification, acceptance and preflight execution, including the base-snapshot probe, so base and candidate see the same layer. `dist/` of a workspace dependency is only mounted if the host lists it in `dependencyPaths`; `outputPathPrefixes` are not mounted. Built `dist/` reflects the host's last build, not the candidate.
- **Mounts.** The view's `dependencyPaths` are bound read-only at their repository-relative paths under `/source`, over the read-only snapshot. `runtimePaths` are bound read-only at the same absolute paths. Sandbox `PATH` is `/runtime/bin:/bin` plus each `runtimePaths` entry that is a directory whose name ends in `bin`. Declaring the file `/usr/bin/bash` does not add `/usr/bin`; the host declares the directory `/usr/bin`, which also provides `env`, `find`, `rm`. `/bin/sh` is unchanged.
- **Writable paths.** Optional `writablePaths` on a prerequisite lists repository-relative directories. Each is an empty private tmpfs of at most 64 MiB (same cap as `/tmp`), mounted after the read-only dependency binds so a bind such as `node_modules` does not hide it, never copied back. The host lists `apps/services/assessment/node_modules/.vite` and `.../.vite-temp` separately. 64 MiB is judged enough for Vite's unit-test cache; exceeding it fails the check with ENOSPC, not preparation. An absent `writablePaths` key stays absent in the profile object passed to `computePreparationPolicyHash`; no empty-array default, so existing hosts keep their hash.
- **Timeout.** When prepared mounts are active, `checkRunner`, `runPinnedNamedCheck`, `runPinnedBaseCheck` and the acceptance runner use a 300 s cap. Without prepared mounts the cap stays 30 s. The existing remaining-deadline accounting still bounds each call.
- **Preflight plan.** `pinnedPreflightPlan` no longer denies when preparation steps exist, provided the selected steps are bound into the plan (the preparation selection hash joins the plan hash, so `PINNED_PREFLIGHT_PLAN_CHANGED` fires if they change). All other gates stay. `host/implementation-routes.md` drops "must require no preparation" for the exit-only verifier.
- **Authorization.** `preparationPolicyHash` (`computePreparationPolicyHash`, `host/verification-preparation.ts:104`) gains `writablePaths` when present, and the frozen selection digest keeps covering the selected steps. A changed declaration needs reauthorization and a base commit already containing the profile change.
- **Stored failures.** The pinned sink `failedPinnedCheck` (`workflow/pinned-codex-workflow.ts`) accepts only `TASK_EXECUTION_FAILED` with a reason in `PINNED_CHECK_FAILURE_REASONS` (`workflow/pinned-task-verification.ts`). Add `PINNED_PREPARATION_FAILED` and `PINNED_LAYER_STALE` to that set. A preparation error (including `sandbox-unavailable`) is thrown as `SdlcError('TASK_EXECUTION_FAILED')` with `metadata.reason` `PINNED_PREPARATION_FAILED` and `metadata.preparationReason` `dependency-view-unavailable`. `runCheck` rethrows these two reasons instead of mapping them to `PINNED_CHECK_UNUSABLE`. The run goes `FAILED` with `lastError.code` `TASK_EXECUTION_FAILED` and `lastError.metadata.reason` as above; the API route's `verification-preparation:<stepId>:<reason>` packet is not used here.
- **Acceptance.** `assertAcceptanceRegistration` keeps requiring a frozen Node registration with `{reportPath}` and still rejects `pretest` steps. A frozen Node script may spawn declared tools such as `vitest` from the mounted layer.
- **Tracing.** The engine runs no preparation step on this route, so `strace` and seccomp tracing are not required. Pinned execution keeps the existing `permitAndRun` guard and `bwrap` isolation.
- **Staleness.** The view does not prove the installed tree matches `pnpm-lock.yaml`, and a dirty install is still mounted. The guards are base vs candidate: a candidate path under the `packagePath` of any selected build (including transitive build dependencies) is denied, because the host's `dist/` was built from base sources. And compare the candidate tree's manifests with those at `baseCommitSha` for `pnpm-lock.yaml`, `pnpm-workspace.yaml`, and in every `package.json` the fields `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `overrides`, `resolutions`, `pnpm`, `packageManager`. Any difference stops before the check with `TASK_EXECUTION_FAILED` and `metadata.reason` `PINNED_LAYER_STALE`.
- **Ceilings.** Every new or edited file stays at most 500 lines and 20480 bytes. `workflow/pinned-linux-runners.ts` is near 7.6 KB, so mount lists live in `workflow/pinned-prerequisite-mounts.ts`.

## Public contract impact

`createPinnedLinuxRunners` runner inputs accept an optional prepared-mounts value (view directory, dependency and writable paths, runtime paths) supplied by the workflow layer, and `createNativeCodexCli` takes no new option. `verificationPreparation.prerequisites[]` accepts optional `writablePaths`, which enters `preparationPolicyHash` only when present. `PINNED_CHECK_FAILURE_REASONS` gains two reasons. The pinned preflight plan hash includes the preparation selection hash. `host/implementation-routes.md` stops describing the pinned runner as dependency-free only.

## Acceptance criteria

1. AC-01: The pinned runners mount declared prerequisites. Given a host profile with one prerequisite declaring `runtimePaths` (including the directory `/usr/bin`) and `dependencyPaths` (including a workspace `dist`) for a fixture package. Then a named check that runs `bash`, `env`, and a binary from `node_modules` exits 0 inside the sandbox. Cases: AC-01.1: the check, verification, acceptance and preflight runners all receive the same mounts, and the preflight plan is not denied for preparation steps; AC-01.2: Given a profile without prerequisites. Then the mount arguments equal today's, the cap stays 30 s, and no preparation runs; AC-01.3: Given a write to the layer, the source or an undeclared path. Then the write fails; AC-01.4: Given a check running longer than 30 s and shorter than 300 s with prepared mounts. Then it completes.
2. AC-02: Preparation failures stop before dispatch. Given a prerequisite whose declared dependency directory is missing, or contains a symlink leaving the repository. Then the run is `FAILED` with `lastError.code` `TASK_EXECUTION_FAILED`, `metadata.reason` `PINNED_PREPARATION_FAILED` and `metadata.preparationReason` `dependency-view-unavailable`, and no segment opens. Cases: AC-02.1: a file changed while copying fails preparation the same way; AC-02.2: Given a dependency directory that contains `.npmrc`. Then preparation succeeds and the mounted copy has no `.npmrc`; AC-02.3: Given a base-snapshot probe that fails after successful preparation. Then the run stores `PINNED_CHECK_BASELINE_FAILED` as before.
3. AC-03: A prerequisite may declare `writablePaths`. Given a check that writes under a declared path inside a read-only `node_modules` bind. Then it succeeds, and the write is absent from the next execution and from the candidate. Cases: AC-03.1: Given an absolute path or a `..` path. Then the profile is rejected naming the field; AC-03.2: Given a changed `writablePaths` after authorization. Then the old authorization no longer matches; AC-03.3: Given a profile without `writablePaths`. Then `computePreparationPolicyHash` equals its pre-change value.
4. AC-04: Dependency changes are denied. Given a candidate tree whose `pnpm-lock.yaml` or listed `package.json` fields differ from the base. Then the run is `FAILED` with `TASK_EXECUTION_FAILED` and `PINNED_LAYER_STALE`, and no command starts. Cases: AC-04.1: an unrelated source change still runs; AC-04.2: Given a host with no prerequisites. Then the manifest and build-package checks are skipped; AC-04.3: Given a candidate that changes a file under a selected build's `packagePath`. Then it is denied with `PINNED_LAYER_STALE`.

## Failure defenses

- A missing view source, an unsafe runtime path or a failed copy fails preparation with `dependency-view-unavailable` inside `PINNED_PREPARATION_FAILED`, never a silent fallback to the dependency-free runner.
- A partial view is never mounted. Each view is private to one execution and removed afterwards, including on abort.
- The Codex model cannot write the layer, the snapshot, or the declared runtime paths. A writable path starts empty and is not part of the candidate.
- `VerificationPreparationSchema` only checks that a `runtimePaths` entry is an absolute toolchain path outside home, tmp, etc and the other denied first segments. The closed symlink target set and worktree or home overlap checks are `assertRuntime` and `runtimeArguments` in `execution/isolated-prerequisites.ts`; their failures at execution time. The pinned route re-parses the prerequisite with `VerificationPreparationSchema` and rejects `runtimePaths` that are missing or inside `runtime.rootDir` or home before mounting.

## Verification plan

- AC-01 to AC-04 use `workflow/pinned-prerequisite-mounts.spec.mjs` with fake preparation output, and `testing/pinned-prerequisite-fixture.spec.mjs` through the real `createPinnedLinuxRunners`. The fixture skips with a visible reason where `bwrap`, `strace` or user namespaces are unavailable.
- Each task runs `pnpm run test:unit`. The final task also runs `pnpm run typecheck`.

## Unresolved questions

_None_

## Assumptions

- The pinned sandbox already mounts `/usr/lib/<triplet>` and the dynamic loader, so dynamically linked `bash` and coreutils run once `/usr/bin` is declared.
- Vite needs writable `node_modules/.vite` and `node_modules/.vite-temp`; both are declared in `writablePaths`.
- The host profile change (prerequisite with a cheap real step, builds, `.corepack` directory) lands in a separately approved commit in fitness-app before the next run.
- Decided: dependencies come from the primary checkout (option A) with a build-package guard; no hydration, worktree or engine build on this route; there is no engine cache of the view; the preflight admission cap stays 30 s; the staleness guards are Codex-only; surfacing `SANDBOX_REPORT_MISSING` is out of scope.
