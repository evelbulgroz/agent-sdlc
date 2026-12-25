# Agent SDLC: implementation route evidence, discard, and pruning

Status: retired 2026-12-25 (implemented in a1943c6). This file is no longer an implementation goal. Companion: [Agent SDLC: governed implementation routes](agent-sdlc-governed-implementation-routes.md). Fitness App opt-in remains later. Route activation and deletion of historical evidence stay unauthorized.

## End state

Operators compare the API and Codex routes using ordinary run records, including failed, blocked, abandoned and archived runs. No extra model call, pair-launch protocol, separate corpus, or route recommendation is needed. Operators can also discard an unmerged, stopped candidate without deleting evidence or closing a financial hold.

## Durable evidence contracts

Add a closed, versioned sanitized implementation projection to the existing runtime store, not a second accounting ledger. Write the run intent before eligibility and per-attempt intent before dispatch. Include asked-for route or unpinned state even when no work started. A governor operation may contain multiple physical attempts; a Codex segment may contain multiple provider exchanges. Use stable run/task/engine-attempt keys and separate governor operation/physical-attempt references. Merge later observations by causal key without inventing dispatch or counting the same operation twice.

| Record | Minimum durable fields |
|---|---|
| Run intent | Requested route and pin mode, base commit, approved spec and obligations, reviewed frozen plan and task fingerprints, engine/governor/policy/runtime versions, package/risk characteristics, check and reviewer policy, and observed operator intervention. Missing legacy inputs remain unknown. |
| Attempt lifecycle | Initial vs repair and entry point, input and retained candidate revision, observed start and elapsed time, denied/started/terminal disposition and reason, role/phase, and admissibility/closure references. Pre-admission blocks are not execution failures. An ambiguous possibly executed attempt stays visible. |
| Observed route | Actual dispatched route where independently evidenced, transport, vendor, model/revision and coverage, retries/failover and mixed-route lineage. Never copy a pin or configured model into a missing observation. |
| Gate outcomes | First-attempt and eventual task verification/acceptance, QA, canonical preflight, Git-approval readiness, and recorded intervention. Timing measures elapsed intervals, not human effort. |
| Accounting | Attributable tokens and usage completeness, estimates/reservations, unresolved holds and independently confirmed billing. Distinguish implementation from critic operations and segments from provider calls. Measured intervals and usage rollups carry coverage; unknown is null, not zero, and partial totals stay partial. Do not count the same held reservation as both estimated settled cost and hold. |

Use the engine store for acceptance/lineage and the governor ledger for admission and charges. Record sanitized provenance references; don't copy credentials, raw prompts, provider payloads, unbounded transcripts or check output to the comparison dataset. Reconcile from authoritative observation after interruption. Keep late accounting observations distinguishable from the original outcome.

## Comparison from live and archived records

Implement in [run evidence](../../../policy/reliability/run-evidence.ts), [route reporting](../../../policy/reliability/report.ts), the [human formatter](../../../cli/human-result.ts), and [archive](../../../persistence/run-archive.ts). Extend the existing versioned JSON/trace/export outputs additively where possible. Version the route-report output when removing `preferredRoute`; neither JSON nor human mode should recommend a default. Preserve provider-free replay and explain scope, coverage, and exclusions in both formats.

- Use both live and archived runtime records. Archive index is discovery, not authority. If a valid live and archived snapshot overlap, select the latest verified record by run/attempt and revision, never double count. Conflicting revisions, corrupt records, and unreadable/missing evidence are surfaced as coverage gaps; a stale archive neither settles a hold nor hides a later attributable governor observation. Test compaction and interrupted archive finalization, not just live queries.
- Publish two cohorts. **Intent-to-run:** group by the requested route, including unpinned, ineligible plans, admission blocks and stopped runs. **Execution:** group by observed route/transport/model at attempt, task and run grain. Keep failed, interrupted and ambiguous started attempts visible; include unknown actual routing and mixed-route candidates as explicit buckets rather than exclude them or assign all credit to the last result.
- Always show numerator, denominator and missingness for metrics. First-attempt acceptance uses the first executed attempt per task and the original run attempt before source repairs; distinguish runs/tasks that never started, not-yet-terminal runs and unknown outcomes. Eventual acceptance includes approved repair but still reflects the full QA and preflight gates at run grain. Counts and durations alone do not measure quality or operator time. Label same-model transport strata with verified, different, or unknown revision parity; separate cross-model route outcomes and warn about gate/configuration drift. Observational traffic is not a controlled experiment.
- Support a read-only selection of ordinary run IDs via `reliability routes` for matched comparison. Refuse to label a match unless base, approved spec/obligations, semantic task and frozen plan contents, relevant candidate inputs, evidence gates and reviewer policy match. Use a versioned semantic comparison projection that strips only declared run-local IDs/timestamps; preserve and compare the original security/authorization hashes separately. Report differences, unknowns, run order and visible intervention; permit side-by-side results without claiming a matched experiment. No pair ID, custom run launcher, new model call or ranking rule.

## Trace-preserving discard

Add `shell discard --run <run-id> --confirm` to the ordinary shell. Use canonical runtime states from [runtime vocabulary](../../../policy/contracts/runtime-vocabulary.ts), not the legacy retention vocabulary. Admit only these unmerged, stopped states:

| Runtime state | Condition |
|---|---|
| `READY_FOR_GIT_APPROVAL` | No delivery claim; the unclaimed Git approval is abandoned atomically on discard. |
| `BLOCKED`, `ESCALATED`, `FAILED`, `BUDGET_EXHAUSTED` | No active execution, claimed continuation or recovery; the operator may explicitly abandon an available but unclaimed retry, reauthorization, or reply. |
| `CANCELLED` | Cancellation is final and closure is proven, not merely requested. |

`Resumable` for this gate means a resume/retry/reply action has an active claim, is applying, or can still act after the proposed discard transition. Merely offering `resume --retry` does not disqualify a stopped run when discard can atomically fence or supersede it. Refuse missing confirmation, foreign or ambiguous ownership, active reservation, unproven writer/process closure, or any delivered run. Other states are not eligible. A financial-only hold with verified closure is not an active reservation.

1. Under the run mutation/lifecycle boundary, validate ownership, state, continuation revision and closure. Persist a discard intent and invalidate the candidate plus pending cards/continuations as one durable compare-and-set. `resume`, `--retry`, `reply`, `watch`, and delivery must respect this marker before doing work; if another valid claim wins, discard refuses. Preserve acceptance history for reporting.
2. Remove only recorded run-owned worktrees using existing cleanup protections. Re-entry reconciles against the durable intent and existing worktree registry; missing worktrees previously removed are idempotent, but uncertain ownership is never treated as success. Persist pending cleanup and reason on partial failure, with no reopening of candidate execution.
3. Persist a terminal receipt with run/candidate bindings, disposition, timestamp, removed/pending worktree IDs, evidence pointers, and sanitized recovery/hold references. Project it in normal status and archive; a repeated confirmed discard returns the same disposition and does not rewrite accounting. Archive worktree-free discarded runs without requiring a new diff or Git delivery. Retain the authoritative governor ledger and recovery references outside the worktree; do not settle, delete or reclassify a hold.

## Pruning and recovery retention

The existing [retention decision](../../../persistence/run-retention.ts) archives by age; [archive finalization](../../../persistence/run-archive.ts) removes the live run directory. Neither age nor a stopped engine state proves the governor process or candidate writers stopped. Place authoritative lease/fence records and any recovery-critical journal in private governor/engine state that is **outside both the worktree and the live run directory**. Exports and archives may contain only sanitized references; compacted snapshots do not replace the live recovery index. Keep historical pilot leases at their existing canonical location until qualified closure or a separately verified migration.

Use the same fail-closed closure check for manual `prune-runs`, automatic pruning, merged-worktree cleanup, and resumed archive finalization. Recheck under lifecycle exclusion immediately before any worktree or live-run removal, including when a partial archive already exists. If canonical state or the locator is unavailable, an admitted operation is ambiguous, a lease is unclosed, or reservations/writers are active, return a structured keep/defer reason; never prune the records needed to recover. Normal legacy runs with no segment/lease evidence remain readable; a missing required lease for a known governed or pilot attempt is not proof of absence. Once closed, allow ordinary retention including financial-only holds, without moving or rewriting their authoritative state.

## Offline acceptance

| ID | Boundary and expected evidence |
|---|---|
| SDLC-11a | A blocked-before-start, denied, failed, timed-out, unknown-route and mixed-route trace lands in its intended cohort. Unknown route/timing/usage is never recovered from request/default/zero. |
| SDLC-11b | Live/archive overlap and interrupted archive finalization produce one observation per attempt with the same denominators before and after archival. Missing/corrupt or conflicting input is surfaced; a later governor accounting update retains its coverage and does not duplicate cost. |
| SDLC-12a | A failed first attempt followed by a successful repair reports first and eventual outcomes separately; original failure remains visible. Same-model strata label revision parity and cross-model cohorts are separate. No recommendation field is emitted. |
| SDLC-12b | Matching ordinary run IDs compare side by side from stored evidence without provider calls. A changed obligation, plan, gate, reviewer policy, or unverified revision is visible and not silently labeled a match. |
| SDLC-13a | Check each allowed runtime state. An unclaimed failed-task retry may be abandoned; a claimed reply/retry/delivery, missing confirmation, unsafe ownership, active reservation or unproven closure blocks. A discard race with resume or delivery has only one winner. |
| SDLC-13b | A stopped, unmerged quiescent run with a financial hold can be discarded. Interrupted cleanup resumes idempotently; status and archived receipt remain readable, all evidence remains attributable, and the ledger and hold remain unchanged. |
| SDLC-13c | An eight-day-old run with an unclosed or unreadable lease survives manual and automatic pruning and partial archive recovery, with its recovery records intact. After verified closure, archive safely even with a financial hold. A later reconciliation still resolves the canonical recovery reference. |

Use the engine done bar in the main draft. Run all comparison, discard, and archive fixtures without a provider call; preserve the unmerged canary and historical usage holds.
