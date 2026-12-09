# Intent

Status: retired 2026-12-08 (implemented on `78b275b`, hardened on `2b55510`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

`classifyFailure` treats `collection-failed` as a test failure. `executePreflightForSnapshot` installs the preflight worktree once more when the sanitized verifier output contains `node_modules missing`, then runs the verifier again. A second output that still contains `node_modules missing` blocks with `HYDRATION_FAILED`. The block message does not say the failure is a busy port, and the blocked reason is not `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE`.

Fitness-app run `2026-11-27-conditioning-delete-menu` wrote the menu and passed unit evidence. The final preflight then failed. Raw artifact `ccf95e4b38e821fff9650881af257def8c9fa4d59f6147562fc04a4a7d567f03` records `node_modules missing`, `coverage: FAIL`, and `collection-failed`, and the result SHA stayed at base `14536f20`. The failure packet classified that output as `infrastructure_failure`. The run escalated with blocked reason `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE` and a lastError message that the preflight failed on a host condition source edits cannot fix, for example a busy port. Hydration had already run: the plan was schema 2.0.0 with one task, so `freshIntegrationCheckout` was true, and a `WORKTREE_HYDRATED` event recorded `cached` false. No engine commit sits between that halt and `2026-11-27-conditioning-delete-menu-2`.

## Non-goals

- Do not raise the 24576-byte prompt ceiling, the 1000-line prompt ceiling, or `PLAN_DOCUMENT_MAX_BYTES`.
- Do not resume run `2026-11-27-conditioning-delete-menu`. Its continuation is stop.
- Do not edit `workflow/nodes/commit.ts`. The committed-preflight path keeps its current halt text.
- Do not edit fitness-app `tools/quality/scripts/quality-test-tools.mjs`.
- Do not change the hydration that already runs for a fresh integration worktree before preflight.
- Do not add `collection-failed` back to the environment pattern.

## Owning context

`review/failure-packet.ts` in agent-sdlc.

## Touched surfaces

- review/failure-packet.ts
- review/failure-packet.spec.mjs
- workflow/preflight-gate.ts
- workflow/preflight-install-failure.spec.mjs

## Invariants and constraints

- `ENVIRONMENT_FAILURE` keeps `EADDRINUSE` and the port-already-in-use pattern. It does not match `collection-failed`.
- `classifyFailure` still checks the environment pattern before the quality, build, and test patterns. After this change, `FAIL: vitest collection-failed in test suite loader` reaches the test pattern and returns `test_failure`.
- The test title `classifyFailure correctly detects error categories` stays. Inside that test, the `collection-failed` classification assertion becomes `test_failure`, and `isEnvironmentFailure('vitest collection-failed in runner')` becomes false. The `Port 3000 already in use` assertion in that test stays `infrastructure_failure`.
- The test title `@ac AC-05 @case AC-05.3 buildFailurePacket classifies EADDRINUSE as infrastructure_failure and keeps the caller target paths` stays, and that call still returns `infrastructure_failure`.
- The test title `preflight failures outside authorized packages are not semantic-repair targets` stays. Its `collection-failed` fixture still asserts `failureReferencesAuthorizedPackage` is false. It does not call `classifyFailure`.
- `repairable` stays `!isEnvironmentFailure(sanitizedOutput) && failureReferencesAuthorizedPackage(...)`. A `collection-failed` output that names an authorized package and does not contain `node_modules missing` is repairable and follows the existing repairable preflight halt, `AUTONOMOUS_REPAIR_RETIRED`.
- The retry runs only inside `executePreflightForSnapshot`. It runs only when the sanitized output contains the exact phrase `node_modules missing`, and only once per call. The first retry calls `invalidateHydrationMarker` and then `hydrateWorktree` for the preflight worktree.
- An `EADDRINUSE` output that does not contain `node_modules missing` does not invalidate the marker and does not call `hydrateWorktree`. It still escalates with `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE` when `repairable` is false.
- `workflow/preflight-gate.spec.mjs` is 20323 bytes on 2026-11-28. This change does not add tests to that file. Its existing titles and assertions stay. New preflight tests live in `workflow/preflight-install-failure.spec.mjs`.
- `workflow/preflight-gate.ts` is 464 lines and 16804 bytes on 2026-11-28. It stays at or under 500 lines and 20480 bytes. `review/failure-packet.ts`, `review/failure-packet.spec.mjs`, and `workflow/preflight-install-failure.spec.mjs` each stay at or under 500 lines and 20480 bytes.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. `HYDRATION_FAILED` is already an SDLC error code. The preflight block uses that code when the install retry still reports `node_modules missing`.

## Acceptance criteria

1. AC-01: `collection-failed` is a test failure and is not an environment failure. Given the strings `FAIL: vitest collection-failed in test suite loader` and `vitest collection-failed in runner`. Then `classifyFailure` of the first string returns `test_failure`, and `isEnvironmentFailure` of the second string returns false. Cases: AC-01.1: the loader string is `test_failure`; AC-01.2: the runner string is not an environment failure.
2. AC-02: A preflight output that contains `node_modules missing` installs once and runs the verifier again. Given `executePreflightForSnapshot` whose first sanitized verifier output contains `node_modules missing` and whose second verifier result has status `OK`. Then `invalidateHydrationMarker` runs once, `hydrateWorktree` runs once after that invalidation, the verifier runs twice, and the snapshot blocked reason is not `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE` or `HYDRATION_FAILED`. Cases: AC-02.1: the second status `OK` does not block as an out-of-scope or hydration failure; AC-02.2: Given the second sanitized output still contains `node_modules missing`. Then the snapshot state is `ESCALATED`, `blockedReason` is `HYDRATION_FAILED`, `lastError.code` is `HYDRATION_FAILED`, and `lastError.message` does not contain `busy port`; AC-02.3: Given the only sanitized output is `Error: listen EADDRINUSE: address already in use :::3000`. Then `hydrateWorktree` is not called and `blockedReason` is `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE`.
3. AC-03: A `collection-failed` preflight that names an authorized package and does not contain `node_modules missing` stays on the repairable halt. Given a sanitized output that contains `collection-failed` and an authorized package path and does not contain `node_modules missing`. Then the failure packet classification is `test_failure`, the snapshot state is `ESCALATED`, `blockedReason` is `AUTONOMOUS_REPAIR_RETIRED`, and `lastError.message` does not contain `busy port`. Cases: AC-03.1: the halt is `AUTONOMOUS_REPAIR_RETIRED` and the message does not mention a busy port.

## Failure defenses

- Calling `hydrateWorktree` a second time after the second output still contains `node_modules missing` is not a success.
- Blocking that second output with `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE`, or with a message that contains `busy port`, is not a success.
- Treating `EADDRINUSE` as `test_failure`, or hydrating the worktree for an `EADDRINUSE` output that does not contain `node_modules missing`, is not a success.
- Leaving the existing `classifyFailure correctly detects error categories` assertion on `infrastructure_failure` for the `collection-failed` loader string is not a success.
- Changing the `EADDRINUSE` test cited as `@case AC-05.3`, or the outside-package `failureReferencesAuthorizedPackage` assertions, is not a success.
- Adding the new preflight tests to `workflow/preflight-gate.spec.mjs` is not a success.
- A `hydrateWorktree` rejection whose code is `HYDRATION_FAILED` is surfaced as `HYDRATION_FAILED`. It is not rewritten into the busy-port message.

## Verification plan

- `review/failure-packet.spec.mjs` proves AC-01. The existing category test keeps its title and changes only the two `collection-failed` assertions. Two new tests cite `@ac AC-01` with `@case AC-01.1` and `@case AC-01.2`, one case id in each title.
- `workflow/preflight-install-failure.spec.mjs` proves AC-02 and AC-03 by calling `executePreflightForSnapshot`. Each new title cites one `@ac` and exactly one `@case`.
- `workflow/preflight-gate.spec.mjs` is run unchanged and still passes, including `@case AC-05.1` for the repairable `AUTONOMOUS_REPAIR_RETIRED` halt.
- Exception to the package done bar: task `verificationCommand` stays `["pnpm", "run", "test:unit"]` because the manifest accepts one `pnpm run` script argv, this host has no `commandPolicy.repositoryScripts`, and execution allows that unfiltered argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a task argv, and this change does not add a host repository script.

## Unresolved questions

_None_

## Assumptions

- On 2026-11-28, `ENVIRONMENT_FAILURE` is `/EADDRINUSE|port \d+ (?:is )?already in use|collection-failed/i`. `classifyFailure` returns `infrastructure_failure` before it considers the test pattern, so the loader string is `infrastructure_failure` today. `isEnvironmentFailure('vitest collection-failed in runner')` is true today.
- The menu preflight command was `pnpm run agent:preflight -- --base 14536f201f0531e4c292bb2964bbf862f79dda9c`. The coverage snippet kept the last 400 characters and truncated the worktree path. Menu-2 reached git approval on a similarly long path, so path length alone does not explain the first failure. This spec does not pick a single cause for the missing install after `WORKTREE_HYDRATED`.
- `executePreflightVerifier` sets `repairable` false when `isEnvironmentFailure` is true or the sanitized output does not reference an authorized package. Removing `collection-failed` from the environment pattern makes an authorized-package `collection-failed` output repairable. `executePreflightForSnapshot` already sends `repairable === false` to `VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE` and every other `FAIL` to `AUTONOMOUS_REPAIR_RETIRED`.
- `workflow/preflight-gate.ts` is not in `boundedPlanningHash`. This edit does not require a new canary qualification.
