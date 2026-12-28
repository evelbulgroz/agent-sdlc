# Intent

A pinned Codex run whose candidate fails its check ends in `FAILED` with `lastError` `TASK_EXECUTION_FAILED`, reason `PINNED_CHECK_CANDIDATE_FAILED`, and an `outputTail`. Every later `shell watch` and `shell status` call (and `shell reply`, before it reaches its own check) for that run exits 70 with `STORE_RECONCILIATION_FAILED: Runtime state and model operations diverged` instead of reporting the failure. The real cause is readable only by opening the run's `runtime.sqlite` by hand. Fitness-app runs `2026-12-27-pwa-modality-data-r4`, `2026-12-27-pwa-modality-chart-r2`, `-r3`, `2026-12-28-pwa-modality-chart-r5` and `-r6` all hit it, and the first three were misread as a store race.

In `persistence/store-integrity.ts` (`reconcile`, the `model_operations` check) only `EXECUTING_IMPLEMENTATION`, `REVIEWING_GENERATION`, `REPAIRING_FAILURE`, `REVIEWING_QA` and `BLOCKED` may hold operation rows missing from `state.modelOperations`. A pinned run that fails after its Codex operation succeeded is `FAILED` with `modelOperations: []` while `model_operations` holds that `codex:` row with status `succeeded`, so the exact-equality branch throws.

## Goal

A `FAILED` run reconciles when its stored operation rows are a superset of `state.modelOperations`, so `shell status` and `shell watch` report the run as `FAILED` (continuation `stop` / `HALTED`) with its `lastError` (code, reason, task id, `outputTail`) in the JSON projection (`--json`, `status.json`); human status lines show only the state and `blocked: TASK_EXECUTION_FAILED`. `shell reply` is out of scope: it still rejects a run with no pending reply (`INVALID_INPUT`, exit 64) and does not carry `lastError`. Every other state keeps the exact-equality check, so real divergence still fails closed.

## Non-goals

- Do not change which states may carry uncommitted operations other than adding `FAILED`; the five existing states keep their allowance, and do not relax the rule for `active_model_operation_id`.
- Do not change the per-row checks that follow (run id, status, usage record ids, output artifact), the event hash chain, interrupt integrity or generation checks.
- Do not change how a pinned run records or retries a failed candidate, the exit code of a failed run (which stays non-zero), or any run state transition.
- Do not touch the fitness-app repository, qualify a canary, or pass `--skip-canary`.

## Owning context

agent-sdlc runtime persistence in `persistence`.

## Touched surfaces

- persistence/store-integrity.ts
- persistence/failed-run-reconciliation.spec.mjs

## Invariants and constraints

- A run in state `FAILED` passes the operations check when every id in `state.modelOperations` has a row and `activeModelOperationId` is null or listed in `state.modelOperations`. `FAILED` joins the existing subset check shared with `EXECUTING_IMPLEMENTATION`, `REVIEWING_GENERATION`, `REPAIRING_FAILURE`, `REVIEWING_QA` and `BLOCKED`, which all keep it; no state is removed from that list.
- A `FAILED` run whose `state.modelOperations` names an id with no row still throws `STORE_RECONCILIATION_FAILED`. The row-level checks that follow still run for every row.
- `reconcile` returns the same `ReconcileResult` shape; no field, artifact, hash input or CLI flag changes.
- `persistence/store-integrity.ts` stays at or under 500 lines.

## Public contract impact

None for flags, receipts or artifacts. `shell status` and `shell watch` on a `FAILED` pinned run stop returning `STORE_RECONCILIATION_FAILED` and return the failure projection instead. `shell reply` behavior is unchanged.

## Acceptance criteria

1. AC-01: A failed run with an uncommitted succeeded operation reconciles. Given a runtime fixture whose run is `FAILED` with `modelOperations` empty and one `model_operations` row with status `succeeded` and a stored output artifact (the artifact hash exists in `artifacts`). Then `reconcile` returns the state without throwing. Cases: AC-01.1: `reconcile` returns a result whose `state.state` is `FAILED`; AC-01.2: the returned `state.lastError.code` equals the stored code.
2. AC-02: Other states still fail closed. Given the same rows for a run in `SPEC_DRAFTING` (one transition from `INITIALIZING`). Then `reconcile` throws `STORE_RECONCILIATION_FAILED` naming `model operations diverged`. Cases: AC-02.1: the throw for `SPEC_DRAFTING`; AC-02.2: the throw for `ESCALATED`.
3. AC-03: A failed run still fails when a committed operation is missing. Given a `FAILED` run whose `modelOperations` names an id with no row. Then `reconcile` throws `STORE_RECONCILIATION_FAILED`. Cases: AC-03.1: the throw names `model operations diverged`.
4. AC-04: The failure is visible through status. Given a `FAILED` run with `lastError` reason `PINNED_CHECK_CANDIDATE_FAILED` and an uncommitted succeeded operation. Then the status projection built from it has state `FAILED` and carries the `lastError` reason and `outputTail`. Cases: AC-04.1: the projection state is `FAILED`; AC-04.2: the projection `lastError.metadata.reason` equals `PINNED_CHECK_CANDIDATE_FAILED`; AC-04.3: the projection `lastError.metadata.outputTail` equals the stored tail.

## Failure defenses

- Dropping the operations check for every state, or ignoring `state.modelOperations` in `FAILED`, is not a success.
- Catching `STORE_RECONCILIATION_FAILED` in the CLI and printing the stored `lastError`, while `reconcile` still throws, is not a success.
- Proving the cases without a real `model_operations` row is not a success.

## Verification plan

- The task owns AC-01 to AC-04 in the new file `persistence/failed-run-reconciliation.spec.mjs`. Case ids AC-01 to AC-04 are used for other behavior in `persistence/store-integrity.spec.mjs`, so each new case is a `node:test` title citing `@ac` and `@case` in the new file, built with `makeFixture` from `testing/test-support.mjs`.
- The task command is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- After this lands, run `shell status` on the existing fitness-app run `2026-12-28-pwa-modality-chart-r6` as the end-to-end check. It is not part of this spec's acceptance criteria.

## Unresolved questions

_None_

## Assumptions

- A failed run may carry a succeeded Codex operation row that was never committed to `state.modelOperations`, because the failure is raised before the task operation is committed.
- Executions of one run are sequential.
