# Governed implementation routes and continuous benchmarking

Status: retired 2026-12-25 (implemented in a1943c6). This file is no longer a coordination baseline for new work. Fitness App AC-12 and release step 3 remain later and were not implemented. `workflow/pilot-dispatch-guard.ts` is already absent; ordinary admission rejects legacy freeze authority. The [Agent SDLC slices](agent-sdlc-route-rollout.md) record the same deferral.

## End goal

Make the headless Codex CLI a first-class, opt-in implementation route in the normal Agent SDLC shell, alongside the existing API routes. The operator chooses the implementation route; the governor authorizes and accounts for its execution; the engine owns the task, workspace, verification, independent review, and delivery boundaries. The selected backend changes who drives the inner loop, not what the run is allowed to do or what counts as acceptance.

Make **ordinary authorized runs the continuous benchmark corpus**. Each run should yield enough comparable evidence to improve route selection over time, whether it succeeds, fails, is blocked, or is abandoned. Comparing routes should be a read-only operation over stored run traces, not a separate launcher, scoring harness, or reason to make more model calls. Operators may deliberately repeat the same spec for a tighter comparison, but those repetitions use the same shell, gates, telemetry, and cleanup as ordinary product runs.

The longer-term outcome is a reusable task-segment contract for other vendor CLIs, such as Claude or Grok. Each backend must qualify under the same governance and evidence requirements. The API routes and API-based critics remain supported.

## Motivation and scope

The [governed headless implementer pilot](../retired/governed-headless-implementer-pilot.md) established feasibility with a pinned CLI, governor reservation, scoped tool bridge, and independent QA. Counts below are governor-recorded implementation operations, not provider requests. They justify integration and better measurement, not claims of equal effectiveness or lower cost.

| Pilot scope | Receipt hash | Result |
|---|---|---|
| `2026-12-22-strength-live-b11fe25506d5` | `8568065d4d35b440592b934ecdc26861c4792337ffac60b1218e70100bb7c030` | Scored, both accepted; 2 Codex vs 19 API operations; no advance. |
| Strength repeat | `8ecdc44cc0a7431ad4b83614412d5b3b0f9cb1063aa9e61f3ee6a06beade73b4` | Outcome only; Codex passed QA, API timed out with usage held. |
| `2026-12-22-pwa-modality-bf4a95f07a86` | `89a72f1d9372c18bd0f5408d542af405850de3f3ab236be266728e2558cfb540` | Outcome only; 1 Codex vs 15 API operations. API passed QA; Codex was rejected. |

PWA QA cited a different file from the one assigned to five cases. The evidence does not establish whether the candidate misplaced the assertions or the reviewer selected or cited the wrong evidence. The rejection stands. The draft review also found that only 62 of 272 sampled Fitness App runs and 368 of 792 tasks with authored paths were replacement-only. This is a conservative estimate: paths added by predecessors can look new against an individual task's recorded base.

| Repository | Responsibility |
|---|---|
| `model-usage-govenor` | Release a supported task-segment route contract and Codex implementation. Own executable qualification, route identity, process launch, reservation, usage settlement, containment, cancellation, recovery, and pricing. |
| `agent-sdlc` | Select the implementation backend at the task boundary of the existing graph. Build the approved task context, mediate tools, enforce candidate and evidence invariants, record durable route attribution, and compare stored traces. |
| `fitness-app` | Enable the supported route through ordinary host policy and the existing shell wrapper. Qualify the normal host workflow using its existing evidence profiles and preflight; own no vendor transport or benchmark-specific launch path. |

Non-goals: changing the default API route policy; adding other vendor CLIs in this release; moving spec, plan, or QA critics to a CLI; giving an agent arbitrary shell, filesystem, or network access; automatically switching defaults based on telemetry; or landing a pilot candidate or canary in `main`.

## Normal run contract

1. **Pin a route, not a workflow.** Proposed: `shell start --implementation-route <route-id>`. An explicit pin takes precedence over ambient implementation preferences and is stored in the brief, approval, and run state. `watch`, `reply`, and recovery reuse it. Both API and CLI pins are governor-enforced exact matches with no alternate route, including under budget pressure. `preferredRouteIds` is not a pin. No pin preserves existing API selection; spec, plan, and QA routing do not inherit it. `--executor minimal` and `AGENT_SDLC_EXECUTOR=minimal` remain compatible legacy selectors for the engine workflow, not route choices; existing invalid-value and disagreement errors remain.
2. **Qualify the full frozen plan before paid implementation.** First release supports replacing or creating bounded regular text files at exact authorized paths, including new test files and required in-scope parent directories. The plan declares create versus replace; evaluate each task against the base plus outputs declared by its ordered dependencies. An undeclared creation, conflicting producer, ambiguous operation, unsupported generator/delete/rename/link, or unsupported check blocks the pinned plan before any paid implementation, with task and reason. Recheck each actual predecessor tree and path at dispatch; creation must target an absent path, replacement an existing regular file. Capability preflight is not a guarantee of later budget or service availability. Never hand unsupported work to another backend.
3. **Use one task contract and one acceptance path.** Both backends get frozen task/spec context, exact edit scope, obligations, and allowed check inputs. The engine owns workspace, path/diff checks, reconciliation, execution-backed verification, canonical preflight, and Git approval. A CLI result proposes completion, never attests acceptance. Without Git delivery authority, stop at `READY_FOR_GIT_APPROVAL` or an earlier genuine halt.
4. **Keep repair opportunities equivalent.** Initial work, task-local automatic retries, and model-backed post-task corrections use the same backend selector. Charge autonomous source-edit retries to the task's `maxAutonomousRepairs` (at most two); charge approved post-task source edits to the run's `maxSemanticRepairs`, not both. Both require repairable failure, bound scope and current revision, quiescence, and remaining authority and limits; model work requires fresh governor admission. Persist debits before acting. `resume --retry` does not reset either allowance on new-contract runs. Only proven non-execution may free a debit. The initial attempt and check-only reruns are not repairs.
5. **Require proven origins on every new engine-managed candidate, pinned or unpinned.** Retained model edits require an independently observed canonical vendor, including from failed attempts. Retained operator edits and deterministic tool output require candidate-bound proof of their actual origin and authorization; approval alone cannot relabel a model's edits. Unknown origin halts independent review and readiness. Roll out enforcement only after all supported producer paths qualify, with no later unpinned exemption. Historical traces remain readable without invented origins. Exclude vendors of retained model edits from review. QA evidence must bind the obligation, case ID, assigned test path and exact executed candidate; duplicate or wrong-file citations do not count.
6. **Version the closed authorization envelope.** Proposed fields: `implementationRouteId` (exact route or null for unpinned), `implementationCostCeilingMicrousd` (cap on estimated implementation exposure for the run, including repairs), `implementationDataScope` (approved model-visible paths, artifacts, and check outputs), and `implementationCredentialMode` (approved credential mode, not a secret). Require explicit limits and scope for a CLI or other newly pinned run; legacy authorizations cannot acquire a pin on resume. Bind each operation ID to the run, frozen plan, task, candidate revision, route, policy/runtime pins, and deadline. An ordinary run uses neither pair launch lock nor manual root activation; equivalent admission and containment must exist before either is retired.

## Governor and process boundary

- **A segment is not an API adapter call.** One admitted segment runs one task attempt. Allow at most one live CLI implementation segment per run across tasks and repairs; keep the run slot fenced across restart until quiescence. The CLI controls its own model/tool loop. The governor owns process lifecycle, admission and accounting; the engine does not spawn the executable or maintain an independent budget.
- **Qualify a supported installation.** Publish how to install and verify the supported CLI build, any patch and companion executable, required host isolation, supported credential mode, and policy configuration. Do not silently substitute stock or differently patched binaries. Keep the route disabled when required isolation, identity, or accounting cannot be verified.
- **Keep the scoped tool boundary.** Use a short-lived, revocable bridge with bounded reads, exact authorized edits, and configured check IDs tied to the current candidate revision. Do not expose a writable checkout, ambient vendor configuration, model-visible credentials, or unrestricted shell/network access. Keep the governor-owned process and egress isolation, dedicated credential, and approved vendor endpoint; keep vendor credentials out of engine tools and shared evidence.
- **Preserve budget and recovery semantics.** Admit before paid work under applicable run, operation, and phase limits. The ceiling is an estimate, not a hard provider billing cap. Fence edits and prove quiescence on cancellation or loss before making the candidate available or allowing another attempt. Re-entry must not double-launch or double-charge. Keep missing or partial usage visible and held as required; elapsed time, ordinary cleanup, or a fresh run must not falsify or erase prior accounting.

## Continual measurement from stored traces

Record a versioned, sanitized observation for each ordinary run and implementation attempt. Redesign `reliability routes` and its trace projections to read live and archived evidence from the existing store, deduplicated by run/attempt identity. No second evidence store, paid evaluator, or mandatory pair ID. Persist the requested route and attempt start before dispatch, including denied or failed attempts. Record the observed route when independently available, even without a result; otherwise keep it unknown, never copy the requested value into it.

| Record | Needed for comparison |
|---|---|
| Comparable inputs | Base commit, approved spec/task/obligation hashes, frozen plan and task identity, evidence profile and package/risk characteristics, engine/governor/policy versions, and comparable QA and preflight configuration. |
| Actual execution | Requested and actual route, transport (`api-call` or `cli-segment`), actual canonical vendor and model identity, revision and account mode where observed, CLI/runtime version where applicable, retries/failover and whether the candidate mixed routes. |
| Outcome | Measured attempt elapsed time, terminal stage and reason, first-attempt and eventual verification/acceptance, repair outcomes, QA, canonical preflight, Git-approval readiness, and observable operator interruptions. Distinguish test identity, test validity, and acceptance. Elapsed time is not hands-on time. |
| Accounting | Populate attempt/task timing, tokens, and cost from measured intervals and attributable operation records, with coverage counts. Separate implementation and QA operation counts, usage completeness, estimates, holds, and confirmed billing. Report physical provider requests or internal exchanges only when observed. Missing values are not zero; partial totals stay partial. |

Use two complementary views:

- **Continual comparison:** use requested-route cohorts for intent-to-run outcomes, including ineligible plans and admission blocks, and observed-route cohorts for execution outcomes. Count started attempts that fail, time out, or lose attribution; show unknown and mixed routes separately, with exclusions and denominators for each metric. Report first-attempt acceptance before any repair separately from eventual acceptance after repairs, at task and run grain. Offer same-model transport strata with revision parity explicitly labeled, and cross-model route outcomes labeled as a combined model/route comparison. Identify drift, differing gate configurations, and sample/missingness counts. Ordinary traffic is observational; do not rank a winner, emit `preferredRoute`, or select a default from it.
- **Matched reruns when needed:** use independent worktrees from the same commit and the same approved spec, tasks, obligations, frozen plan, evidence gates, and reviewer policy. Pin one route per run, refuse substitution, and compare existing trace records side by side. Record input drift, run order, and any observable intervention. If matching or identity is not established, retain both outcomes but label the comparison accordingly.

### Trace-preserving discard

`agent-sdlc shell discard --run <run-id> --confirm` may abandon an unmerged, stopped run in `READY_FOR_GIT_APPROVAL`, `BLOCKED`, `ESCALATED`, `FAILED`, `BUDGET_EXHAUSTED`, or `CANCELLED`. An available but unclaimed retry or delivery action does not itself block discard; the same lifecycle lock arbitrates claims and revokes remaining authority. Refuse active dispatch/continuations, live reservations, unknown ownership, or unproven process/writer closure. Apply the same closure guard to automatic and manual pruning and archive finalization; age is not proof of closure. Store recovery records outside the disposable live run directory. Preserve evidence and the ledger; a quiescent financial hold neither blocks safe discard nor changes because of it. Cleanup is idempotent and removes only run-owned worktrees.

## Acceptance criteria

| ID | Observable requirement |
|---|---|
| AC-01 | Normal shell pins API or Codex across re-entry and budget pressure, with no substitution. Unpinned selection and critic routing are unchanged. |
| AC-02 | Before paid implementation, a pinned plan admits a declared creation followed by a dependent replacement, but rejects a later unsupported task or a known segment/budget infeasibility with its reason. |
| AC-03 | Governor reserves before spawning; unsupported runtime, isolation, credentials, or budget deny launch. |
| AC-04 | Concurrent dispatch, timeout, and restart cannot bypass the single-segment fence or settle ambiguous usage as zero. |
| AC-05 | Both backends preserve the same task-local retry allowance and separate run-wide post-task correction budget. Scope, approval and limits apply across repair entry points and resume; no counter reset or pin loss. |
| AC-06 | Valid candidates on either route reach readiness only through common execution-backed gates; independently reject stale or unauthorized changes, wrong-file evidence, and Git delivery without approval. |
| AC-07 | New pinned and unpinned candidates require proven model, operator, or deterministic-tool origin for each retained contribution. Unknown origins halt; known retained model edits from failed attempts participate in reviewer exclusion. |
| AC-08 | Failed, blocked, unknown, and mixed attempts remain in the appropriate denominator. Archiving does not duplicate or drop them or replace missing measurements with zeros. |
| AC-09 | `reliability routes` separates first-attempt from eventual acceptance and same-model from cross-model outcomes; it emits no route preference. |
| AC-10 | Two matched ordinary runs can be compared from stored evidence without a provider call, pilot grant, or host scorer. |
| AC-11 | Discard and pruning preserve evidence and recovery, refuse active/unquiesced runs, and leave quiescent financial holds untouched. The discard receipt remains readable after archival. |
| AC-12 | Fitness App opts in through its ordinary wrapper; disabling Codex preserves API routing and historical trace readability. |

## Release and retirement

1. Publish exact-route API admission and the qualified Codex segment contract in the governor first. Qualify admission, identity, containment, cancellation, and recovery offline; keep credentials and raw payloads out of traces.
2. Qualify ledger readers, reporting and cleanup independently. Wire the ordinary engine, repairs and QA to supported published contracts; hold pinned dispatch until same-run registration and binding compatibility qualify. Prove common acceptance offline and meet the engine done bar without weakening baselines.
3. Qualify the Fitness App wrapper and canonical preflight. With separate approval, observe a bounded real ordinary run before wider opt-in. Use its ordinary trace, not a paired experiment.
4. Retire pilot entry points only after equivalent safeguards are qualified. Keep `workflow/pilot-dispatch-guard.ts` until ordinary admission independently rejects legacy pilot plans and grants and tests prove they cannot fall through as ordinary runs. Then remove the redundant guard with the old dispatch wiring. Keep historical outcomes and unresolved ledger recovery readable. Never merge the canary into `main`.

Inventory includes committed and local-only pilot work; promote mechanisms rather than merging pilot branches wholesale.

| Repository | Promote or adapt | Keep as offline regressions | Retire from product dispatch |
|---|---|---|---|
| Agent SDLC | Scoped tools/lease, task brief, candidate lineage and QA binding (`execution/pilot-fixture-*`, `persistence/pilot-fixture-lease.ts`, `review/pilot-author-*`, `workflow/pilot-task-review.ts`) | Scope, tool parity, lineage, and wrong-file evidence cases | `cli/commands/pilot-*`, pair/provision/activation workflow, scratch delivery, obsolete dispatch guard after the cutover gate |
| Governor | `governor/pilot-codex.ts`, CLI transport/relay/sandbox, launch supervision, identity, pricing and `ledger/ledger-pilot*` lifecycle invariants | Admission, isolation, timeout, settlement and recovery cases | `governor/pilot-live-task.ts` pair orchestration, live smoke and one-shot grants; no deletion of outstanding holds |
| Fitness App | Ordinary wrapper policy and canonical verification, no vendor transport | Offline host gate and evidence qualification cases | `tools/pilot-launch-readiness.mjs`, `tools/pilot-prerequisites.mjs`, fixed launchers, pair comparison/reporting and support recorder |
