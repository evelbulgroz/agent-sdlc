# Intent

Status: implemented in `workflow/pinned-multi-task-resume.spec.mjs` and `testing/multi-task-resume-driver.mjs`. The shared fixture gained a `probe.drive` hook and `input.extraCriteria` (small deviation from "leave unchanged").

Every zero-cost graph test drives one task, or a two-slice plan that stops at `EXECUTING_IMPLEMENTATION`. Nothing drives a multi-task pinned run through the real `resume` handoffs to `READY_FOR_GIT_APPROVAL`. A live five-task run is the first place that path runs, and each failed attempt spends instance segments (7 of 32 remain). This spec adds a deterministic driver so handoff defects surface in `pnpm run test:unit`.

## Goal

A scripted two-task pinned plan (two vertical slices, one task each) runs through the real `SdlcWorkflowRuntime` graph and the real `resume` command to `READY_FOR_GIT_APPROVAL`, both uninterrupted and interrupted between the tasks, with no live model and no ledger spend.

## Non-goals

- No change to engine behaviour, admission, ledger, policy or caps.
- No live Codex, no real sandbox.
- No plans with more than two tasks, and no `shell watch` loop (covered by the existing single-task shell mode).
- No change to `workflow/pinned-multi-task-preflight.spec.mjs` assertions.
- No engine change to add a `reason` to the stale-completion stop; `07-pinned-segment-stop-reports-its-reason.md` covers it.

## Owning context

agent-sdlc `testing`, `workflow`, `cli`.

## Touched surfaces

- testing (a new driver module and a per-task fake segment). `testing/pinned-codex-workflow-fixture.mjs` is 734 bytes under its limit and assumes one task in places; it gains only a `probe.drive` hook, and the driver is built on `setup` and `workspaceFixture`.
- workflow/pinned-multi-task-resume.spec.mjs (new)

## Findings that motivate the spec

- The two-slice test ends with an enabling slice. Only a `slice` checkpoint enters QA, and only QA leads to preflight (`workflow/pinned-preflight-plan.ts:36-37`), so that plan cannot reach git approval. The last slice must be vertical.
- `resume` on that fixture fails with `STORE_RECONCILIATION_FAILED` because two databases exist for one run id. `taskQualityFixture` calls `initialize()` (`testing/quality-test-support.ts:33`), which writes `'a'.repeat(64)` hashes to `.agent-sdlc/<runId>/runtime.sqlite`. `workspaceFixture` writes the real run and artifacts to `route-workspace/runtime.sqlite`. `resume` opens the first via `resolveRunPaths`. `useRuntimePaths: true` (`testing/frozen-route-workspace-fixture.mjs:14`) puts both in one database; `exercisePinnedCodexGraph` sets it only for `shell`. No engine defect and no artifact seeding is needed.
- `persistence/store-integrity.ts:352-422` checks artifact references (goal, draft, manifest, interrupts, outputs). It does not look up the capability, evaluator, prompt-policy, role or workflow hashes; `ensureConfigurationCurrent` compares them with `RoleRegistry`.
- One graph invocation walks execution, slice QA, the next task, preflight and final review (`routeAfterTasks`, `routeAfterQaCritic`). An uninterrupted run is one `resume` hop. Only an injected loss (throw from `onBoundary` at `pinned-slice-critic-returned` in slice 1) forces a second hop.
- Registration is per run: `registerFrozenImplementationRoute` returns the stored ref after the first completion.
- `shell` mode already runs real `resume` to `READY_FOR_GIT_APPROVAL` for one task and is the closest precedent.

## Invariants and constraints

- The driver calls production `resume`; no second implementation of handoff logic. Calling `startExternalTransition` to reach the end is not a success.
- Seed `checkpointState` before the first `resume`, as `shell` mode does.
- Call `useWallClock(input)` before binding the approval; otherwise `AUTHORIZATION_EXPIRED` follows (fixture approval is dated 2026-11-01). It sets a 60-second route deadline; raise it if slow.
- Each fixture test file may cite only approved case ids, or preflight stops with `PINNED_PREFLIGHT_COVERAGE_NOT_PROVEN`.
- Share runs across AC-02 to AC-04 (a full run takes ~23 s and `test:unit` is serial).
- Files stay at or under 500 lines and 20,480 bytes. Production scripts are `.ts`; specs are `.mjs`. No host names in engine files.

## Public contract impact

None. Test-only.

## Acceptance criteria

1. AC-01: One database. Cases: AC-01.1: the driver's database path equals `resolveRunPaths(runId, rootDir).databasePath`; AC-01.2: goal, draft and manifest artifacts resolve in the ledger and the five configuration hashes equal `RoleRegistry.load().hashes`; AC-01.3: `resume` reconciles without `STORE_RECONCILIATION_FAILED`.
2. AC-02: Handoffs, on two vertical slices with one task each. Cases: AC-02.1: uninterrupted, exactly 1 `resume` reaches `READY_FOR_GIT_APPROVAL`; AC-02.2: with a loss at `pinned-slice-critic-returned` in slice 1, after hop 1 the state is `REVIEWING_QA`, task 1 `completed`, task 2 `pending`, 1 segment; after hop 2 the state is `READY_FOR_GIT_APPROVAL`, task statuses are `completed`, `completed`, and slice 1's QA is not dispatched twice; AC-02.3: in both runs exactly 2 segments launched and 1 registration.
3. AC-03: Inherited tree. Cases: AC-03.1: task 2's parent tree is task 1's target tree; AC-03.2: task 2's candidate contains task 1's edits.
4. AC-04: No leaked state, asserted on the interrupted run. Cases: AC-04.1: final lease `drained`, none `open`; AC-04.2: every quality-budget reservation (`store.quality.getBudget(runId).reservations`) is `consumed`, none `reserved`; AC-04.3: the segment count (driver launch count or `registered-task-segment` events) is 1 after hop 1 and 2 after hop 2, never reset.
5. AC-05: Faults. Cases: AC-05.1: a second segment whose completion evidence carries a stale `candidateRevision` stops in `EXECUTING_IMPLEMENTATION` with `OPERATION_NOT_PERMITTED`, task 2 not `completed`, no preflight event, not `READY_FOR_GIT_APPROVAL`; do not assert that `reason` is absent; AC-05.2: a second-segment edit with a stale `expectedRevision` is denied (`workflow/pinned-candidate-tools.ts:101-102`); the MCP reply surfaces only `OPERATION_NOT_PERMITTED`, not the `STALE_CANDIDATE_REVISION` reason, and the run still reaches ready; AC-05.3: a variant that leaves the second lease open stops short of `READY_FOR_GIT_APPROVAL` with the lease `open`.

## Failure defenses

- Reaching `READY_FOR_GIT_APPROVAL` through `startExternalTransition` directly is not a success.
- Bypassing reconciliation, or seeding fake ledger entries for configuration hashes, is not a success.
- A single-hop run does not prove handoffs; AC-02.2 is required.
- Asserting only the final state without the lease, reservation and count checks is not a success.

## Verification plan

- Task 1: one-database setup and AC-01.
- Task 2: driver, per-task fake segment, AC-02 to AC-04.
- Task 3: fault variants (AC-05), README line in `testing/` docs if the layout spec requires one.
- Command `pnpm run test:unit`; done bar `pnpm run done`.

## Assumptions

- The bare `stop()` without a `reason` (`workflow/task-segment-handoff.ts:43`) is a known diagnostics gap, tracked in `07-pinned-segment-stop-reports-its-reason.md`; AC-05.1 asserts code, state and task status only.
- Host-mode preflight with two tasks is untested; the driver uses sandbox-mode preflight with a scripted runner.
- Reviews: `06-...-claude.md` ran this design end to end; `06-...-grok.md` agrees on the blockers. The interrupted run shows no engine change is needed.
