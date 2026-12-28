# Intent

Fitness-app run `2026-12-27-pwa-modality-data-r3` (pinned Codex route, `pinned-layer-pwa` prerequisite) failed the base check with `PINNED_CHECK_BASELINE_FAILED`, exit 1, output `bwrap: Can't mkdir /source/apps/frontends/fitnessapp-pwa-frontend/dist: Read-only file system`. The profile declares that `dist` directory in `writablePaths` so the PWA's unit suite can run a production build. The directory is gitignored and is not a declared dependency, so it exists in neither the snapshot nor the dependency view.

`pinnedMountArguments(mounts, snapshotDirectory)` in `workflow/pinned-prerequisite-mounts.ts` emits `--size N --tmpfs /source/<entry>` for each `writablePaths` entry, but `withPinnedPreparedMounts` creates the writable mount points only in the private dependency `viewDirectory`. `/source` is bound read-only from the snapshot, and bwrap cannot create a mount point under a read-only bind. A writable path works today only when an ancestor is a declared dependency path whose view already contains the mount point (assessment's `node_modules/.vite`). A writable path whose ancestors are not mounted fails every pinned execution of that package.

## Goal

Every `writablePaths` entry gets a mount point in the snapshot before the sandbox starts, and the mount points that the execution created are removed after it settles, with the same release rules the `dependencyPaths` mount points already have. A host can then declare a writable scratch directory anywhere in the target package, including a gitignored directory that is absent from the snapshot.

## Non-goals

- Do not change `assertPinnedSnapshotFiles`, `observeSource`, `preparePinnedEvidence`, or the source hash, evidence binding or preparation hash computation.
- Do not change what is mounted, the mount order, the 64 MiB tmpfs size, the 300 s cap, the `secretPaths` filter, or the host profile schema.
- Do not copy contents into or out of a writable path. Contents stay discarded.
- Do not change the release rules: only directories this call created are removed, deepest first, a non-empty directory is left in place, and concurrent executions on one snapshot stay unsupported.
- Do not touch the fitness-app repository, qualify a canary, or pass `--skip-canary`.

## Owning context

agent-sdlc pinned Linux sandbox execution in `workflow`.

## Touched surfaces

- workflow/pinned-prerequisite-mounts.ts
- workflow/pinned-writable-mountpoints.spec.mjs
- host/implementation-routes.md

## Invariants and constraints

- When `snapshotDirectory` is given, `pinnedMountArguments` calls `makeMountpoint(snapshotDirectory, entry, created)` for every `writablePaths` entry as well as every `dependencyPaths` entry, before building `args`. The `created` record and `release` are shared, so one `release()` removes both kinds, deepest first.
- A writable path that already exists as a directory in the snapshot is not recorded and not removed. A writable path that exists as a non-directory fails with `PINNED_PREPARATION_FAILED` `runtime-mount-unavailable`, after releasing what the call recorded, as for dependency paths.
- A writable path that lies inside a declared dependency path (for example `node_modules/.vite`) follows the same rule as every other writable path: it goes through `makeMountpoint(snapshotDirectory, entry, created)`, so the snapshot directory is created, recorded and removed by `release()`. The view-directory mount point stays as well. The release leaves no directory the call did not create.
- The existing view-directory `makeMountpoint(viewDirectory, entry)` call in `withPinnedPreparedMounts` stays.
- `workflow/pinned-prerequisite-mounts.ts` stays at or under 500 lines. `host/implementation-routes.md` stays at or under 24576 bytes and 500 lines.

## Public contract impact

None. No CLI flag, host profile field, receipt, artifact or hash input changes. `pinnedMountArguments` keeps its signature and result shape.

## Acceptance criteria

1. AC-01: A writable path absent from the snapshot gets a mount point and loses it after release. Given a temp snapshot containing `apps/app/src.ts`, and mounts with no `dependencyPaths` and `writablePaths` of `apps/app/dist`. Then after `pinnedMountArguments(mounts, snapshot)` the directory `apps/app/dist` exists, and after `release()` a recursive listing of the snapshot equals its listing before the call. Cases: AC-01.1: the directory exists after the call and the arguments contain `--tmpfs` with `/source/apps/app/dist`; AC-01.2: the listing after release equals the listing before; AC-01.3: a writable path `scratch/cache` whose parent `scratch` is absent creates both segments and release removes both, deepest first.
2. AC-02: Pre-existing and non-empty directories are respected. Given the setup of AC-01 with `apps/app/dist` already present as an empty directory, and separately with a file written into a created writable directory after the call. Then release leaves the pre-existing directory, and release leaves the non-empty directory with its file without throwing. Cases: AC-02.1: a pre-existing empty `apps/app/dist` is not removed; AC-02.2: a created writable directory holding a file stays after release and release does not throw.
3. AC-03: A non-directory at a writable path fails cleanly. Given `dependencyPaths` of `node_modules` (absent from the snapshot) and a later `writablePaths` entry that is a regular file in the snapshot. Then the call throws `PINNED_PREPARATION_FAILED` with `preparationReason` `runtime-mount-unavailable` and the snapshot listing equals the listing before the call. Cases: AC-03.1: the call throws that error; AC-03.2: `node_modules`, created earlier in the same call, is gone and the listing equals the listing before the call.
4. AC-04: Dependency and writable paths share one release. Given `dependencyPaths` of `node_modules` and `writablePaths` of `apps/app/dist`. Then one `release()` removes both created mount points and the listing equals the listing before. Cases: AC-04.1: the listing after one release equals the listing before; AC-04.2: given `dependencyPaths` of `node_modules` and `writablePaths` of `node_modules/.vite`, the listing after one `release()` equals the listing before the call, and the arguments place `--tmpfs` `/source/node_modules/.vite` after the `node_modules` bind.
5. AC-05: The route documentation states the guarantee. Given `host/implementation-routes.md` after this change. Then its Linux check runners section states that writable paths get a mount point in the snapshot that is removed after each execution. Cases: AC-05.1: the section contains `writable paths get a mount point in the snapshot that is removed after each execution`.

## Failure defenses

- Relaxing `assertPinnedSnapshotFiles`, teaching `observeSource` about writable paths, or leaving the mount point in the snapshot is not a success.
- Removing a directory that existed before the call, or using a recursive removal, is not a success.
- Creating the mount point only in the view directory, which is the current behavior and the failure, is not a success.
- Proving the cases only by checking the arguments, without a snapshot listing, is not a success.

## Verification plan

- The docs task runs first and authors the sentence. The workflow task then owns AC-01 to AC-05, including the AC-05 case that reads `host/implementation-routes.md`, so no task leaves `pnpm run test:unit` red. Case ids AC-01, AC-02 and AC-05 are already used by `workflow/pinned-mountpoint-release.spec.mjs` (AC-03 and AC-04 by `testing/pinned-prerequisite-fixture.spec.mjs`) for other behavior, so the new cases live in the new file `workflow/pinned-writable-mountpoints.spec.mjs`; each is a `node:test` title citing `@ac AC-0N` and `@case AC-0N.M`. They use temp directories and start no real process.
- The task command is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- After this lands, rerun fitness-app `docs/specs/ready/02-pwa-daily-stress-modality-data.md` on the Codex route as the end-to-end check. It is not part of this spec's acceptance criteria.

## Unresolved questions

_None_

## Assumptions

- Earlier spec: docs/specs/retired/01-pinned-mountpoints-leave-no-trace.md
- bwrap mounts a tmpfs over an existing empty directory under a read-only bind without writing to the snapshot.
- Executions against one persistent snapshot are sequential.
