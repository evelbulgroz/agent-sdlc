# Intent

Status: retired 2026-12-27 (implemented on `9564a46`). This file is no longer a `check-spec` goal.

## Goal

Pinned Linux sandboxes cannot resolve `localhost`, so any check that starts a Node test runner, dev server or HTTP client fails before it runs a test. Give every pinned sandbox a minimal, synthetic, read-only name-resolution baseline so loopback hostnames resolve while the network stays isolated.

Evidence, measured on 2026-12-27 against fitness-app run `2026-12-27-assessment-contribution-modality-3` (task `derive-modality`). The base-snapshot probe of `pnpm --filter @fitness-app/assessment-service run test` stopped as `PINNED_CHECK_BASELINE_FAILED` after `pretest` passed. `test:unit` (`vitest run --config vitest.config.ts`) died with `Startup Error: Error: getaddrinfo EAI_AGAIN localhost`. Probe through `createPinnedLinuxRunners().checkRunner` (script run as `node probe.mjs` in the sandbox):

```
today:          {"hosts":false,"nsswitch":false,"lo":["lo"],"lookup":"EAI_AGAIN","listen127":"ok","listenLocalhost":"EAI_AGAIN"}
synthetic /etc: {"hosts":true,"nsswitch":true,"lo":["lo"],"lookup":"127.0.0.1","listen127":"ok","listenLocalhost":"ok"}
```

So the loopback interface is up and TCP to `127.0.0.1` works. Only name resolution is missing: the sandbox root is `--tmpfs /` and nothing provides `/etc/hosts` or `/etc/nsswitch.conf`. Same bwrap isolation flags plus two read-only binds, run against the fitness-app assessment package with its dependency layer mounted:

| Config | Without `/etc` binds | With `/etc/hosts` and `/etc/nsswitch.conf` |
| --- | --- | --- |
| `vitest.config.ts` (unit) | exit 1, `EAI_AGAIN localhost`, 0.3 s | exit 0, 49 files, 369 tests passed, 5.3 s |
| `vitest.integration.config.ts` | exit 1, `EAI_AGAIN localhost` | exit 0, no test files matched (`include: integration/**`, `boundary/**`) |

The gap affects every host and service on the pinned route, not only fitness-app. Hosts have no sanctioned way to close it: `runtimePaths` rejects `/etc` by schema, and declaring the host `/etc` would expose host identity files.

## Non-goals

- No network access. Keep `--unshare-net` and every other isolation flag in `workflow/pinned-linux-runners.ts` unchanged.
- No DNS resolver, no `/etc/resolv.conf`, no `/etc/passwd`, `/etc/group`, `/etc/hostname`, `/etc/ssl`, and no bind of the host `/etc` or any host file. Nothing outside the two synthetic files is added.
- No new host-profile field, no schema change, no preparation policy hash change. The baseline is engine-owned and not host-configurable.
- Do not change API-route behavior, the 30 s and 300 s caps, `verificationPreparation`, or `PINNED_CHECK_FAILURE_REASONS`.
- Do not edit fitness-app. The host re-runs after this lands.

## Owning context

workflow

## Touched surfaces

- workflow/pinned-sandbox-etc.ts
- workflow/pinned-sandbox-etc.spec.mjs
- workflow/pinned-linux-runners.ts
- testing/pinned-prerequisite-fixture.spec.mjs
- host/implementation-routes.md

## Invariants and constraints

- **Content.** Exactly two files, with fixed content defined as constants in `workflow/pinned-sandbox-etc.ts`: `/etc/hosts` is `127.0.0.1 localhost\n::1 localhost\n`, and `/etc/nsswitch.conf` is `hosts: files\n`. Nothing is derived from the host or from candidate content.
- **Delivery.** The files are written with mode `0o444` into a private `mkdtemp` directory per execution, bound read-only at `/etc/hosts` and `/etc/nsswitch.conf`, and the directory is removed after the sandbox exits on success, failure or abort. Binds go before `--remount-ro /` like the other mounts. A write failure throws `SdlcError('TASK_EXECUTION_FAILED')` with `metadata.reason` `PINNED_PREPARATION_FAILED` and `metadata.preparationReason` `sandbox-etc-unavailable`, never a silent fallback to no `/etc`.
- **Scope.** Applies to all pinned Linux execution paths (check, verification, acceptance, preflight) with or without prepared mounts, because the files grant no capability. The `/etc` binds must not collide with a declared `runtimePaths` entry; `/etc` is already outside the allowed runtime path prefixes, so no schema change is needed, and the runner must still fail closed if a prepared mount ever targets `/etc`.
- **Size.** `workflow/pinned-linux-runners.ts` is near 8 KB, so the new logic lives in `workflow/pinned-sandbox-etc.ts`; every new or edited file stays at most 500 lines and 20480 bytes.
- **Writes.** A write to `/etc/hosts` or `/etc/nsswitch.conf` from inside the sandbox fails (read-only bind and read-only root).

## Public contract impact

No exported signature changes. Pinned sandbox filesystem layout gains `/etc/hosts` and `/etc/nsswitch.conf`. `host/implementation-routes.md` documents that the pinned sandbox resolves `localhost` and nothing else. No authorization, preparation or runtime-digest input changes; the implementer must confirm that no stored hash covers the bwrap argument list (it does not today: `pinnedMountArguments` and `executePinnedLinuxProcess` only feed `bwrap`).

## Acceptance criteria

1. AC-01: Loopback hostnames resolve in every pinned sandbox. Given a check running `node` with `dns.lookup('localhost')` and `net.listen(0, 'localhost')` plus a connect to it. Then it exits 0 and resolves `127.0.0.1`. Cases: AC-01.1: the check, verification, acceptance and preflight runners all provide the files; AC-01.2: the same holds with and without `preparedMounts`; AC-01.3: Given a lookup of any other name (for example `example.com`). Then it still fails and no outbound connection is possible.
2. AC-02: The files are fixed and immutable. Given a sandbox process that reads `/etc/hosts` and `/etc/nsswitch.conf`. Then the content equals the constants and no other `/etc` entry exists. Cases: AC-02.1: a write or `rm` of either file fails; AC-02.2: the host `/etc/hosts` content (add a distinctive line in a fixture-only override of the source path, or assert absence of the host hostname) never appears.
3. AC-03: Lifecycle and failure. Given an execution that ends normally, fails, or is aborted. Then the private `/etc` directory is removed. Cases: AC-03.1: Given the temp directory cannot be written. Then the run is `FAILED` with `TASK_EXECUTION_FAILED`, `PINNED_PREPARATION_FAILED` and `preparationReason` `sandbox-etc-unavailable`, and no command starts.
4. AC-04: Existing behavior is unchanged. Given the existing `testing/pinned-prerequisite-fixture.spec.mjs` and `workflow/pinned-prerequisite-mounts.spec.mjs` cases. Then they pass unmodified except for added assertions, the 30 s and 300 s caps are unchanged, and no isolation flag is removed.

## Failure defenses

- Missing files are never ignored: failure to create them fails the execution with a named preparation reason instead of running a sandbox that behaves differently from the qualified one.
- Content is constant and engine-owned, so a candidate, a host profile or the Codex model cannot influence resolution.
- The fixture asserts the negative cases (other names fail, writes fail) so a future change that widens `/etc` is caught.

## Verification plan

- AC-01 to AC-03 use `workflow/pinned-sandbox-etc.spec.mjs` (argument construction, constants, lifecycle, failure reason, no process) and `testing/pinned-prerequisite-fixture.spec.mjs` through the real `createPinnedLinuxRunners`, skipping visibly where `bwrap` or user namespaces are unavailable.
- Reuse the fixture's probe style. The measured probe above is the reference for expected output.
- Each task runs `pnpm run test:unit`. The final task also runs `pnpm run typecheck`.
- Downstream, not part of this spec: re-run the fitness-app pinned check (`pnpm --filter @fitness-app/assessment-service run test`) on the base snapshot; expected to pass unit tests in about 6 s (369 tests measured). Confirm there that `test:integration` still matches no files or passes.

## Unresolved questions

_None_

## Assumptions

- The pinned sandbox already provides a working `lo` interface under `--unshare-net` (measured: `lo` present, `listen 127.0.0.1` ok).
- Node resolves `localhost` through glibc `getaddrinfo` with `hosts: files`, so the two files are sufficient (measured: `lookup` returns `127.0.0.1`).
- Services whose checks need real external servers (databases, network) remain outside the pinned route; they stay on the canonical preflight outside the sandbox.
