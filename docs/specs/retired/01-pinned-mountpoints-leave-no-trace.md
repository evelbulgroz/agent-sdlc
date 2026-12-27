# Intent

Fitness-app runs `2026-12-27-assessment-contribution-modality-r5` and `-r6` (pinned Codex route, `pinned-layer-assessment` prerequisite declared) passed the base check and the Codex implementation, then failed at the task acceptance checkpoint with `TASK_EXECUTION_FAILED`, `failureReason: candidate-source-or-preparation-changed`, `checkpointId: task-derive-modality-…`.

`pinnedMountArguments(mounts, snapshotDirectory)` in `workflow/pinned-prerequisite-mounts.ts` calls `makeMountpoint(snapshotDirectory, entry)` for every declared `dependencyPaths` entry, because bwrap cannot create mount points under a read-only bind. Task verification and the base check run in a throwaway copy, so the empty directories are harmless there. Task acceptance (`workflow/pinned-task-acceptance.ts`, `preparePinnedEvidence`) runs in a persistent snapshot under `worktrees/pinned-evidence-*` and calls `observeSource()` before each command and again after the receipts. `observeSource()` runs `assertPinnedSnapshotFiles`, which rejects any directory that is not an ancestor of a manifest file (`workflow/pinned-check-snapshot.ts`, `if (!entry.isFile() || !expected) return changed()`). The left-over empty directories (`apps/services/assessment/node_modules`, `packages/*/dist`, `packages/*/node_modules`) therefore fail the second observation, or the first one on any later command that reuses the snapshot. `workflow/pinned-preflight.ts` asserts its snapshot after a mounted run in the same way.

Any host package that declares `dependencyPaths` fails acceptance on this route until this is fixed. The engine commit `6e40be6` ("mount prepared dependencies for acceptance runs") did not exercise a persistent snapshot with real mount points.

## Goal

A pinned sandbox execution that receives prepared mounts leaves its snapshot directory exactly as it found it. Mount points that the execution created are removed after the command settles, whether it exits zero, exits non-zero, throws, times out or is aborted. Directories that existed before the execution are never touched. A directory at a mount point path that is not empty after the command is left in place, so `assertPinnedSnapshotFiles` still rejects a command that wrote into the snapshot.

## Non-goals

- Do not change `assertPinnedSnapshotFiles`, `observeSource`, `preparePinnedEvidence`, or the evidence binding, source hash or preparation hash computation. The observer is not loosened, and it does not learn about mount points.
- Do not copy the snapshot per execution.
- Do not change what is mounted, the mount order, `writablePaths` handling (their mount points are made in the private view directory, not the snapshot), the 300 s cap, or the `PINNED_PREPARATION_FAILED` reasons.
- Do not change `populatePrerequisiteCandidateView` or the `secretPaths` filter.
- Do not change the host profile schema or any host profile.
- Do not touch the fitness-app repository.
- Do not qualify a canary, and do not pass `--skip-canary`.

## Owning context

agent-sdlc pinned Linux sandbox execution in `workflow`.

## Touched surfaces

- workflow/pinned-prerequisite-mounts.ts
- workflow/pinned-linux-runners.ts
- workflow/pinned-mountpoint-release.spec.mjs (new)
- workflow/pinned-prerequisite-mounts.spec.mjs
- workflow/pinned-linux-runners.spec.mjs
- testing/pinned-prerequisite-fixture.spec.mjs
- host/implementation-routes.md

## Invariants and constraints

- `pinnedMountArguments` records which mount-point directories it created, meaning each path segment under the snapshot root that did not exist before this call. It returns that record to its caller as a release function alongside `args` and `pathDirectories`. A call without `snapshotDirectory` or without mounts returns a release function that does nothing. If creating a mount point throws (for example a non-directory at a mount-point path), the call first releases the directories it already recorded, then throws `PINNED_PREPARATION_FAILED` with `preparationReason` `runtime-mount-unavailable`, so a failed preparation leaves the snapshot as found.
- The recorded list is consumed by the first `release()`; later calls are no-ops, so a second `rmdirSync` never throws `ENOENT`.
- Release removes only the recorded directories, deepest first, with `fs.rmdirSync`. It never removes a directory that was not recorded and never uses a recursive removal. A directory that is not empty is left in place and is not an error. Any other failure is thrown as `PINNED_PREPARATION_FAILED` with `preparationReason` `runtime-mount-unavailable`, after every remaining recorded directory has still been attempted.
- `execute` in `workflow/pinned-linux-runners.ts` is synchronous and returns the promise from `withSandboxEtc`. A synchronous `finally` around that return would run while bwrap is alive. Release must follow the `withSandboxEtc` pattern: await the sandbox promise (in a `finally` of an async wrapper), then call `release()`, so it runs after success, a non-zero exit, a spawn error, a timeout and an abort, and never while the sandbox process or its descendants may still run.
- A mount-point path that already exists as a directory in the snapshot is not recorded and is not removed. A path that exists as a non-directory still fails with `PINNED_PREPARATION_FAILED`.
- Two executions against one snapshot, one after the other, each create and release their own mount points. Concurrent executions against one snapshot are out of scope and are not supported.
- `workflow/pinned-prerequisite-mounts.ts` and `workflow/pinned-linux-runners.ts` each stay at or under 500 lines.

## Public contract impact

No CLI flag, host profile field, receipt, artifact or hash input changes. Two exported signatures change: `pinnedMountArguments` gains a `release` member in its result (the existing exact-shape assertion in `workflow/pinned-prerequisite-mounts.spec.mjs`, case AC-01.2 there, is updated in the same task as the return-type change), and `createPinnedLinuxRunners` gains an optional process-runner parameter that defaults to `executePinnedLinuxProcess`, used as the test seam for AC-03.

## Acceptance criteria

1. AC-01: Release removes exactly the directories the call created. Given a temp snapshot directory containing `apps/app/src.ts` and a pre-existing empty `packages/lib` directory and a pre-existing `packages` parent, and mounts whose `dependencyPaths` are `node_modules`, `apps/app/node_modules` and `packages/lib/dist`. Then after `pinnedMountArguments(mounts, snapshot)` the three mount-point directories exist, and after `release()` a recursive listing of the snapshot equals its listing before the call, including the pre-existing empty `packages/lib`. Cases: AC-01.1: the listing after release equals the listing before for the three paths above; AC-01.2: a pre-existing empty `packages/lib` stays and its created child `dist` is removed; AC-01.3: calling `release()` a second time is a no-op; AC-01.4: a call without mounts or without `snapshotDirectory` returns a no-op release; AC-01.5: with `packages` existing and `packages/new` absent, a mount point `packages/new/dist` creates two segments and release removes both, deepest first; AC-01.6: a non-directory at a later mount-point path makes the call throw `PINNED_PREPARATION_FAILED` `runtime-mount-unavailable` and the snapshot listing equals the listing before the call.
2. AC-02: A command that wrote into a mount point is not erased. Given the setup of AC-01 and a file written into `node_modules` after `pinnedMountArguments` returns. Then `release()` does not throw, `node_modules` and its file remain, and `assertPinnedSnapshotFiles` over that snapshot and its original manifest throws `candidate-source-or-preparation-changed`. Cases: AC-02.1: release does not throw and leaves the non-empty directory and its file; AC-02.2: the other recorded directories are still removed; AC-02.3: `assertPinnedSnapshotFiles` throws `candidate-source-or-preparation-changed`.
3. AC-03: The runner releases after every outcome. Given the `execute` path of `workflow/pinned-linux-runners.ts` driven through the injected process runner of `createPinnedLinuxRunners` (no real bwrap) that settles in each way below. Then the snapshot listing after the call equals the listing before it. Cases: AC-03.1: the spawn exits 0; AC-03.2: the spawn exits non-zero; AC-03.3: the spawn rejects with an error; AC-03.4: the signal aborts before the spawn settles; AC-03.5: release does not run before the injected runner has settled.
4. AC-04: A persistent snapshot passes the observer across mounted runs. Given the real bwrap sandbox fixture in `testing/pinned-prerequisite-fixture.spec.mjs` and a persistent snapshot written by `writePinnedCheckSnapshot`. Then after two sequential mounted `checkRunner` executions, `assertPinnedSnapshotFiles` over that snapshot and its manifest returns without throwing, and each mounted command reaches the sandbox, so a denial before `pinnedMountArguments` cannot leave the observer green without creating a mount point. Cases: AC-04.1: after one mounted execution that reached the sandbox the observer passes; AC-04.2: after a second mounted execution on the same snapshot the observer passes; AC-04.3: the fixture skips visibly when bwrap is unavailable, as the existing cases do; AC-04.4: a mounted command that attempts to write `junk.txt` at the snapshot root fails and the file does not exist afterwards.
5. AC-05: The route documentation states the guarantee. Given `host/implementation-routes.md` after this change. Then its Linux check runners section states that mount points created for prepared mounts are removed after each execution and that pre-existing directories and non-empty mount-point directories are left in place. Cases: AC-05.1: the section contains `mount points created for prepared mounts are removed after each execution`; AC-05.2: the section contains `pre-existing directories and non-empty mount-point directories are left in place`.

## Failure defenses

- Relaxing `assertPinnedSnapshotFiles` to ignore empty directories, or teaching `observeSource` about declared mount points, is not a success.
- Removing mount points with a recursive removal, or removing a directory that existed before the call, is not a success.
- Swallowing a release failure other than a non-empty directory is not a success.
- Releasing while the sandbox process or its descendants may still run is not a success.
- Proving AC-04 only with a fake spawn is not a success; the real-sandbox fixture must run when bwrap is available.
- Raising a timeout, or skipping the second observation in acceptance, is not a success.

## Verification plan

- Case ids already used in an existing spec file are occupied. `workflow/pinned-prerequisite-mounts.spec.mjs` already cites AC-01.1, AC-01.2 and AC-02.2 for other behavior and keeps those tests; only the exact-shape assertion in AC-01.2 there is updated for the new `release` member. The new cases therefore live in the new `workflow/pinned-mountpoint-release.spec.mjs`, which proves AC-01 and AC-02 on temp directories with no sandbox and also AC-05. Each case is its own `node:test` title citing `@ac AC-0N` and `@case AC-0N.M`.
- `workflow/pinned-linux-runners.spec.mjs` proves AC-03 (free there) with the injected process runner; its existing cases use the real bwrap and skip without user namespaces, so they are not the model.
- `testing/pinned-prerequisite-fixture.spec.mjs` proves AC-04 in the real sandbox with a 60 s signal. The dependency copy takes about 13 s.
- AC-05 is proved by a case in `workflow/pinned-mountpoint-release.spec.mjs` that reads `host/implementation-routes.md`. The task that authors that test must also author the two sentences, or the docs task must run first, so no task leaves `pnpm run test:unit` red. `host/implementation-routes.md` is 321 lines and 20669 bytes, above the 20480-byte ceiling; keep the two sentences inside 24576 bytes and 500 lines.
- The task command is `pnpm run test:unit`.
- The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- After this lands, rerun fitness-app `docs/specs/ready/01-assessment-contribution-modality.md` on the Codex route as the end-to-end check. It is not part of this spec's acceptance criteria.

## Unresolved questions

_None_

## Assumptions

- bwrap leaves no host-visible directories of its own under the read-only source bind once the mount points exist in the snapshot. The r6 leftover snapshot contained only the directories made by `makeMountpoint`.
- Executions against one persistent snapshot are sequential, as in `preparePinnedEvidence`, where `executeCheckpointObligations` awaits each command.
- `host/implementation-routes.md` is already 20669 bytes, in the band the authoring contract tolerates.
- `.agents/sdlc-host.json` of the engine host profile has `specDraftDir` `docs/specs/drafts`.
