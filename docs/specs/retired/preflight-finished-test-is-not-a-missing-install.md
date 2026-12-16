# Intent

Status: retired 2026-12-16 (implemented on `44e3638`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

A preflight log that already contains a finished test script must stay a test failure when pnpm also prints its missing `node_modules` warning. A log that only reports a missing install still gets one reinstall.

## Goal

`executePreflightForSnapshot` skips the install retry when the sanitized verifier output contains both `Test failed. See above for more details.` and `node_modules missing`. It then follows the same blocked reason as that output would follow without the `node_modules missing` phrase. The hydration marker stays, and preflight status is not `OK`. Output that contains `node_modules missing` and does not contain `Test failed. See above for more details.` still invalidates the hydration marker, installs once, and runs the verifier again. When the result after that install contains both phrases, the call does not install again and does not use `HYDRATION_FAILED`. It follows the same `blockedReason` and `lastError.code` as that result with the `node_modules missing` phrase removed, leaves the marker written by the install in place, and does not record preflight status `OK`.

## Non-goals

- Do not resume fitness-app run `2026-12-16-pwa-strength-e1rm-saved-charts-5` or any earlier saved-charts run.
- Do not edit fitness-app.
- Do not treat a finished test script as a passing preflight.
- Do not delete or weaken the existing bare-phrase and mixed-output tests in `workflow/preflight-install-failure.spec.mjs`.
- Do not add tests to `workflow/preflight-gate.spec.mjs`.
- Do not raise the 500-line or 20480-byte file ceilings.

## Owning context

workflow

## Touched surfaces

- workflow/preflight-gate.ts
- workflow/preflight-install-signal.ts
- workflow/preflight-install-failure.spec.mjs

## Invariants and constraints

- The install retry stays inside `executePreflightForSnapshot`. It still runs only once per call.
- A sanitized output of `node_modules missing` whose second result is `OK` still installs once and does not block as `HYDRATION_FAILED`.
- A second sanitized output that is `node_modules missing` and does not contain `Test failed. See above for more details.` still escalates with `blockedReason` `HYDRATION_FAILED` and `lastError.code` `HYDRATION_FAILED`. The message does not contain `busy port`.
- A second sanitized output that contains `Test failed. See above for more details.` and `node_modules missing` does not call `hydrateWorktree` again. Its `blockedReason` and `lastError.code` match that output with the `node_modules missing` phrase removed. That `blockedReason` is not `HYDRATION_FAILED`. The hydration marker written by the one install stays. Preflight status is not `OK`.
- An `EADDRINUSE` output that does not contain `node_modules missing` still does not call `hydrateWorktree`.
- The predicate lives in `workflow/preflight-install-signal.ts`. `workflow/preflight-gate.ts` calls it and stays at or under 500 lines and 20480 bytes. The new file and `workflow/preflight-install-failure.spec.mjs` each stay at or under 500 lines and 20480 bytes.
- Existing test titles in `workflow/preflight-install-failure.spec.mjs` stay, including both `@case AC-02.1` tests, both `@case AC-02.2` tests, `@case AC-02.3`, and `@case AC-03.1`.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. `HYDRATION_FAILED` remains the block for a repeated missing-install output that is not a finished test script. A repeated output that contains `Test failed. See above for more details.` keeps that output's ordinary `blockedReason` and `lastError.code`, the marker from the one install, and a preflight status other than `OK`.

## Acceptance criteria

1. AC-01: A finished test script that also warns about `node_modules` is not an install failure. Given sanitized verifier output that contains `Test failed. See above for more details.` and `node_modules missing`. Then `hydrateWorktree` is not called, the hydration marker stays, `blockedReason` is not `HYDRATION_FAILED`, and preflight status is not `OK`. Cases: AC-01.1: Given that output and the same output with the `node_modules missing` phrase removed. Then both runs verify once, install zero times, record the same `blockedReason`, that reason is not `HYDRATION_FAILED`, leave the hydration marker in place, and do not record preflight status `OK`; AC-01.2: Given a first output of `node_modules missing` followed by both phrases, and the same first output followed by both phrases with `node_modules missing` removed. Then both runs verify twice, install once, leave the hydration marker in place, do not record preflight status `OK`, and record the same `blockedReason` and `lastError.code`, and that `blockedReason` is not `HYDRATION_FAILED`.

## Failure defenses

- Skipping the install retry for a bare `node_modules missing` output is not a success.
- Calling `hydrateWorktree` after `Test failed. See above for more details.` is not a success.
- Marking that finished-script output, including the second result that contains both phrases, as preflight status `OK` is not a success.
- Classifying that second result as `HYDRATION_FAILED` is not a success.
- Removing the hydration marker after that second result is not a success.
- Changing the existing `@case AC-02.2` assertion that a second bare `node_modules missing` output is `HYDRATION_FAILED` is not a success.

## Verification plan

- `workflow/preflight-install-failure.spec.mjs` proves AC-01.1 with one new title that cites `@ac AC-01` and `@case AC-01.1`. The title calls `executePreflightForSnapshot` twice. It asserts that each run verifies once, installs zero times, records the same `blockedReason`, that reason is not `HYDRATION_FAILED`, `getHydrationMarkerPath` still exists, and the snapshot does not record preflight status `OK`.
- The same file proves AC-01.2 with one new title that cites `@ac AC-01` and `@case AC-01.2`. The title calls `executePreflightForSnapshot` for `node_modules missing` followed by both phrases, and for `node_modules missing` followed by those phrases with `node_modules missing` removed. It asserts that both runs verify twice and install once, that both leave `getHydrationMarkerPath` in place, that both record the same `blockedReason` and `lastError.code`, that the reason is not `HYDRATION_FAILED`, and that neither snapshot records preflight status `OK`.
- The existing tests in that file stay and still pass.
- Task `verificationCommand` is `["pnpm", "run", "test:unit"]`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once.

## Unresolved questions

_None_

## Assumptions

- pnpm 9.15.9 prints `Local package.json exists, but node_modules missing, did you mean to install?` from the lifecycle error path after a script has already exited non-zero. For a `test` script the reporter line before that warning is `Test failed. See above for more details.`
- Fitness-app run `2026-12-16-pwa-strength-e1rm-saved-charts-5` recorded both lines after `@fitness-app/strength-spreadsheet-import:test` reported `# fail 9`. The gate then escalated with `HYDRATION_FAILED` and message `Canonical preflight still reports node_modules missing after reinstall`.
- On 2026-12-16, `workflow/preflight-gate.ts` is 495 lines and 18612 bytes. `workflow/preflight-install-failure.spec.mjs` is 123 lines and 6778 bytes.
