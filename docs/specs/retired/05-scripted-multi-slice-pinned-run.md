# Intent

Status: retired 2027-01-02 (implemented as a scripted stage matrix over 1, 2 and 5 slices plus a preflight-wiring test; a multi-task driver across `resume`/`shell watch` handoffs was not built). This file is no longer a `check-spec` goal.

Runs `-18` to `-21` found bugs that only a multi-slice pinned run reaches. Existing pinned specs use one slice or a synthetic governor that skips the accounting check: `FakeModelGovernor` is `synthetic: true` and echoes `request.operationId`, and `pinnedQaDispatch` (`workflow/pinned-qa-governor.ts`) compares the reserved id with the requested id and reads the ledger proof only when a `governed` port is present.

## Goal

A bounded, zero-cost harness drives a pinned run from admit to `READY_FOR_GIT_APPROVAL` for 1, 2 and 5 slices, with a scripted Codex segment, the real ledger and a real governed QA port whose `execute` is stubbed, so each stage that can work for one slice and fail for many is exercised.

## Non-goals

- No live model, network, bwrap or systemd. The real sandbox stays in spec 03's opt-in probe.
- No engine behavior change; defects found are fixed separately.
- Do not replace existing fixtures; reuse `testing/fake-pinned-shell-segment.mjs`, `testing/pinned-codex-workflow-fixture.mjs` and `testing/pinned-plan-support.mjs` where they fit.

## Owning context

agent-sdlc `testing`, `workflow`.

## Touched surfaces

- testing/scripted-pinned-run-fixture.mjs (fixture only, no assertions)
- testing/scripted-pinned-run.spec.mjs
- testing/scripted-pinned-run-faults.spec.mjs

## Invariants and constraints

- Stage list the harness must cover: admit, implementer segment, candidate bridge, slice QA operation id, slice closure receipts, preflight coverage union, final review dispatch id, `READY_FOR_GIT_APPROVAL`.
- The QA port is a real `PinnedGovernedQaPort` with the real ledger; only `governedQa.execute` is stubbed. `FakeModelGovernor` is not used for QA.
- Each slice reserves its QA id after earlier reviews are stored and immediately before that slice's critic request. Reserving all ids up front is not allowed.
- Segment means an implementer task-segment lease, one per task. QA dispatch intents are counted separately, one per vertical slice. QA operations are not segments.
- Plans come from one builder taking `{slices, receiptsPerSlice, enablingSlice}`.
- The 5-slice case runs in a few seconds with a stubbed critic and no sandbox.
- The fixture is split from the specs so no file exceeds 500 lines.

## Public contract impact

None. Test-only.

## Acceptance criteria

1. AC-01: QA ids with the real guard. Given a 2-slice plan. Then for each slice, the stored dispatch intent's `governorOperationId` and the `operationId` on the raw request that reached `governedQa.execute` both equal `buildCriticOperationId` for the same generation, and slice 2's generation is greater than slice 1's. Cases: AC-01.1: slice 1; AC-01.2: slice 2; AC-01.3: with the alignment reverted in a scratch worktree, the case fails.
2. AC-02: Coverage union. Given five accepted slices with receipts partitioned by slice. Then preflight coverage passes. Cases: AC-02.1: pass; AC-02.2: a mutation that reads only the last closure's `receiptHashes` denies with `PINNED_PREFLIGHT_COVERAGE_NOT_PROVEN`.
3. AC-03: Shapes. Cases: AC-03.1: 1 slice reaches `READY_FOR_GIT_APPROVAL`; AC-03.2: 2 slices; AC-03.3: 5 slices; AC-03.4: an enabling slice charges a segment, owns no QA receipt and leaves coverage unchanged.
4. AC-04: Accounting. Cases: AC-04.1: segment leases equal the task count; AC-04.2: QA dispatch intents equal the vertical slice count.
5. AC-05: Crash boundaries, 2-slice plan. Fault after reserve, after dispatch, after the receipt, and after slice closure. Then resume reuses the reserved operation id, creates no second reservation, and either finishes that slice's QA or stops with a diagnostic whose operation id is the reserved one. Cases: AC-05.1 to AC-05.4 one per boundary; a resume that reaches `READY_FOR_GIT_APPROVAL` with a missing receipt fails; `STORE_RECONCILIATION_FAILED` with no operation id fails.
6. AC-06: Pinned-path edit. Given a later slice whose declared edit touches a pinned file after the base check passed. Then the run denies with `PINNED_FILE_MODIFIED` naming the path (message per spec 02). Cases: AC-06.1.
7. AC-07: Budget across slices. Cases: AC-07.1: a review ceiling consumed by earlier slices denies slice 5's QA; AC-07.2: a per-slice counter reset that would hide the denial is not present.

## Failure defenses

- Stubbing the operation-id guard, or using `FakeModelGovernor`, is not a success.
- Reserving all QA ids before the first critic request is not a success.
- Calling `resolveEffectiveGeneration` in the test instead of asserting the stored intent and raw request is not a success.
- Hand-writing receipts instead of producing them through the run is not a success.

## Verification plan

- Task 1: fixture and AC-01 to AC-04. Task 2: faults, pinned-path edit and budget (AC-05 to AC-07).
- Task command `pnpm run test:unit`; done bar per `AGENTS.md`.

## Unresolved questions

_None_

## Assumptions

- The real ledger and `PinnedGovernedQaPort` can run in-process without cgroup qualification.
- The harness can advance a run between stages, so the reserve-then-request window is observable.
