# Backlog

Open work for `@evelbulgroz/agent-sdlc`. Keep items short, evidence-linked and actionable.

## Governed Codex routes

**Status (2026-12-26):** implemented in `a1943c6` and retired under `docs/specs/retired/`. The governor pin is `1.4.0`. Host AC-12 and its wrapper preflight remain later. **Closed** for agent-sdlc and the governor.

## Reassess critic constraints and contributions

**Origin:** downstream host canary (runs `2026-10-29-host-canary-4` to `-7`, October 2026).

**Observed**
- Runs 4 and 6 failed `canary qualify` with `QA_ACCEPTANCE_DIVERGENCE` ("GAP AC-02") although the implementation and test were correct: the cases the critic called missing (`null`, `undefined`, string) were asserted after the first 3 and so were not packed. Run 7 passed after the canary AC was narrowed to 3 inputs. The unconditional 3-assertion cap has since been removed: a pack keeps every assertion until the 24 KB / 1,000-line budget or the 80-line file cap forces eviction down to the first assertion.
- When eviction does omit assertions, the packed brief still gives no signal, so a reader can take the critic's claim at face value.
- Critic output varies between runs: the plan critic raised two P1 findings on run 5 for a fixture that produced none on runs 4 and 6.
- The plan `doneBar` text was hardcoded in `review/critic-input-packing.ts` and triggered P1 findings; clarified in `b9efef4`.
- The implementer is not told about the 3-assertion limit, so passing depends on assertion order.

**Questions to answer**
1. False-negative rate: how often do the critics pass a defective change? No mutation-style evidence exists yet. Use deliberately wrong implementations and weak tests as seeded defects.
2. False-positive rate and cost: how many reruns and tokens do critic-only failures cost across recorded runs?
3. Is the 24 KB / 1,000-line budget the right constraint once every fitting assertion is packed? Should it be a host-profile setting, scaled by AC count, or replaced by per-AC excerpt selection?
4. Should the packed brief flag omitted assertions (for example "N assertions not shown") and should the implementer prompt state the limit?
5. Which critic outcomes should block (`QA_ACCEPTANCE_DIVERGENCE`, plan P1) versus advise, given that the deterministic host `verify` receipt is the real gate?
6. How do we reduce run-to-run variance (pinned reviewer, repeat-and-agree, or grounding checks like the existing citation verifier)?

**Out of scope until answered:** weakening critic gates. That changes engine behaviour that was qualified in isolation.

**Done when:** the questions above have evidence-backed answers and each resulting change is specced and covered by tests.

## Further canary run-time reductions

**Origin:** live canary runs 9 and 10 against the reference host (November 2026). Run time fell from about 3,240 s to about 1,426 s after worker-pool hydration, batched blob writes, native realpath, a shared admission verify set and `tool` spans. Run 10 breakdown: prepare 412 s, evidence 302 s, implementer 168 s, `tool` 328 s, critic 30 s, plus about 155 s of startup.

**Candidates (none approved; each keeps every verification unless stated)**
1. **Child-side recipe verification (about 64 s/run).** `commandBridge` re-runs `verifyRecipeInputs` although the trusted parent verifies before and after execution. Dropping it is a defence-in-depth decision and needs explicit sign-off.
2. **Overlapped hydration (about 100–300 s/run).** Prepare is 9 hydrations of about 42 s plus an 83 s final checkpoint. First confirm whether a task worktree depends on the previous checkpoint. Needs an engine graph change.
3. **Worker-thread engine verify (about 100 s/run).** Verification is syscall-bound; `tsconfig.build.json` rewrites only static imports, so a build-safe worker design is required.
4. **Plan gate (about 63 s)** and **`live-run` startup (about 30 s per invocation, 4 invocations).** Not yet profiled beyond the admission dedupe.
5. **Evidence adapter variance.** The adapter takes 9–10 s on 3 invocations and 19–20 s on 5; cause unknown.
6. **Residual `pnpm --filter` overhead.** About 5 s per command after the three manifest hashes is inferred, not measured.
7. **Driver tail (about 190 s)** between run end and driver exit (preflight, cleaning, archiving) is not broken down.

**Done when:** each adopted change has a measurement before and after, tests, and a confirming canary that passes 7/7 invariants.

## Surface implementer "blocked" summaries

**Origin:** qualification case N1 (November 2026). The implementer refused to edit on contradictory requirements and asked which rule wins in its `complete` summary, but the engine recorded only a generic `evidence-failed` with no operator-visible question.

**Candidate:** when the implementer completes with no file edits, publish its summary as a diagnostic or interrupt on the failed snapshot. Fail-closed behaviour stays unchanged.

**Done when:** an N1 rerun shows the implementer's question in `status.json`, and a test covers it.

**Status (2026-11-09):** the engine already carries `lastSummary` on the failed result and the status projection shows it as `tasks[].failureMetadata.lastSummary`. `testing/qualification/refusal-scenario.spec.mjs` covers it. N1b live rerun (2026-11-09, run `2026-11-09-sdlc-92125131`): `FAILED` with `TASK_EXECUTION_FAILED`, and `status` showed `tasks[0].failureMetadata.lastSummary` naming the contradiction. **Closed.**

## Plan critic P1 on boilerplate shadow paths

**Origin:** qualification case C1 (2026-11-09, run `2026-11-09-sdlc-06451a1c`).

**Observed:** on a clean two-file helper spec the plan critic raised one P1 (`tasks[0].shadowPaths` holds only category labels, no recovery action). The run stopped at `WAITING_FOR_PLAN_ACCEPTANCE` and reached `READY_FOR_GIT_APPROVAL` (7/7) only after `accept_residual`. N8 and N2 on similar specs raised none, so this is critic variance on engine-generated plan text, not a spec defect.

**Candidate:** either the generated `shadowPaths` carry concrete recovery statements, or the plan critic rubric stops treating the generated labels as a defect. Measure the false-positive rate over several clean runs first.

**Done when:** at least five clean tier 2 runs on unseen specs raise no plan critic P1, or each P1 names a real defect.

## Attempt cap continues and quality-gate text survives a write

**Origin:** A host run halted on `fetch-sweep-task` with `failureReason` `tool-calls` on attempt 2. The deleted attempt artifact listed 188 tool calls because earlier calls stayed in the shared array. The per-attempt cap is 150. An earlier run replaced `quality-gate failed` finding text with the generic file-modified sentence after the next source write. Those finding lines were not retained.

**Status (2026-11-12):** implemented. The spec is retired at `docs/specs/retired/attempt-cap-and-quality-feedback.md`. `pnpm run test:unit` covers AC-01 through AC-05. **Closed.**

## New-clone declaration shape and overlapping windows

**Origin:** review of `docs/specs/retired/first-run-quality-and-critic-feedback.md` (2026-11-13). `execution/task-quality-gate.ts` is at 499 lines, so a change there needs a split first.

**Observed:** the declaration regex misses `export abstract class`, indented declarations, and `function*`, which NestJS-style hosts use. Two identical production files that each hold several classes can report overlapping runs, such as `1-16` and `9-16`. A deliberate new copy is accepted only through a baseline jscpd entry. The exceptions file does not allow it.

**Done when:** a spec decides which declaration forms count, whether overlapping windows collapse to one finding, and whether an exceptions entry may allow a new copy. The gate stays within 500 lines and 20480 bytes.

## Recall only reviewed learnings

**Origin:** downstream host graduation pass, 23 November 2026. `.learnings.jsonl` held 27 entries from 1 October to 19 November. Four `observed` traps graduated to the handbook. Twenty-three `user-stated` entries at confidence 9 were task prompts and were eligible for the three recall slots.

**Status (2026-11-24):** implemented. The spec is retired at `docs/specs/retired/learning-recall-accepts-reviewed-entries.md`. Store rows with `source: user-stated` stay searchable and stay out of `resolveScopeLearnings`. `roles/upstream-recall.spec.mjs` covers AC-01 through AC-04. **Closed.**

## Ledger measurements on the next run cohort

**Origin:** course reflection, engineering quality and integration. The 10-start deepening cohort already showed `semanticRepairsCount: 0` and no route exhaustion when multi-vendor fallback was preserved.

**Candidate:** one read-only pass over the next cohort of `runtime.sqlite` archives. Report prefix-cache hit rate (`cacheReadTokens` against `inputTokens` on 50–150 tool-call turns), first-pass `complete` against defects caught in `AUDIT_REQUIRED` and attempt 2/3, critic cost share against defects caught, and route cost per task. Write the numbers back into the reflection. No dashboard and no new merge gate.

**Done when:** that cohort has been measured and the reflection records which of the four questions the numbers answer.

## Split the planning hash before the next comment-only stale

**Origin:** `boundedPlanningHash` binds `/^task-.*\.ts$/` and the planning contract schemas. A comment in `execution/task-quality-gate.ts` or `execution/task-scope.ts` stales the hash and forces a canary re-run.

**Candidate:** the next time that happens, split the hash into a schema part and an implementation part so an offline fixture run covers an implementation-only change. Do not do the split in advance.

**Done when:** a comment-only edit in one of those two files no longer requires a hosted canary, and the schema part still fails closed when a planning contract changes.

## Provider adapter changes wait for a provider change

**Origin:** course reflection. Schema strict-mode, reasoning effort, prompt-cache breakpoints, and credit-depletion failover already live in `/home/ulrik/version-control/lib/ts/model-usage-govenor/` (`PROVIDER-CAPABILITIES.md`).

**Candidate:** edit an adapter when that provider's request shape changes. Do not open a parity project ahead of that change.

**Done when:** the next forced provider change updates that adapter and its capability card, and no unused parity layer has been added.

## Pinned check proof follow-ups

**Origin:** a host run whose pnpm test check could never pass in the sandbox; the base-snapshot probe is specced in `docs/specs/retired/02-pinned-check-proves-base-before-dispatch.md`.

**Candidates (none approved)**
1. **Probe at `check-spec` / `shell start`.** Run the base probe before a run is created so an unrunnable check is reported at spec time. Needs an isolated runner available to those commands, which the installed CLI does not supply yet.
2. **Declared base-failing checks.** The probe requires exit `0` on the base tree. If test-first tasks prove common, add an explicit per-task field in the task plan marking the check as expected to fail on base. Do not infer this from exit codes or output.
3. **Sandbox-runnable host checks.** A host `pnpm --filter … run test` check cannot run in the sandbox (no `bash`, no `node_modules`). The host needs a runnable check argv, or a deliberate decision about mounting dependencies; see `host/implementation-routes.md`.
4. **Runs already stuck** on the old lost-check path (`resume` / `INFRASTRUCTURE_RETRY`) are not repaired by the probe.

## Operator-approved Codex repair after a failed host preflight

**Origin:** design review of `docs/specs/retired/pinned-host-preflight.md` (2026-12-28), which leaves repair out. That spec is implemented and retired. The sandboxed preflight stores no failure output to repair from.

**Observed**
- The API route can offer one single-use, operator-approved repair for an eligible `test_failure` (`workflow/preflight-repair-offer.ts`, `workflow/preflight-repair-resume.ts`). Other failures escalate or go to quality review.
- The Codex route has no equivalent. A failed check or preflight ends the run, and `executePinnedCodexQualification` accepts only a first attempt (`PINNED_FIRST_ATTEMPT_REQUIRED`).
- The API repair cannot be reused as is: `execution/preflight-repair-executor.ts` runs `MinimalExecutor` in a worktree, while Codex edits immutable candidates through the task bridge.

**Candidate (not approved):** offer the same kind of approval card on the Codex route. On approval, open one second Codex segment with its own admission, reservation and operation ID. It starts from the failed candidate, receives the sanitized failure report, and stays within the approved paths and data scope. The result repeats task verification, acceptance, slice QA, host preflight and final review. No automatic repair.

**Questions to answer**
1. How many stored host preflight failures are eligible test failures inside the approved paths? Build this only if enough are.
2. Does the existing authorization cover the second segment's cost and deadline, or does the approval need to extend them?
3. How are the first attempt's task selection, closure and QA records superseded without losing their provenance?
4. Should a failed named check on the candidate (`PINNED_CHECK_CANDIDATE_FAILED`) be eligible too?

**Done when:** the questions have evidence-backed answers, a spec is approved, and tests cover an approved repair that passes, a declined offer, a second failure that ends the run, and an interrupted repair that is not relaunched.


## Multi-task graph resume driver

**Origin:** review of the no-multi-task-driver trade-off after the pinned-run hardening (2027-01-02). The retired spec 05 records that no driver was built.

**Observed:** no zero-cost test drives a multi-task pinned run through `resume` to `READY_FOR_GIT_APPROVAL`. An attempt on the two-slice graph fixture stopped at `STORE_RECONCILIATION_FAILED: Referenced artifact aaaa… is missing`, because the fixture wrote the run to a different database than the one `resume` opens.

**Candidate:** spec `docs/specs/retired/06-multi-task-graph-resume-driver.md`. Implemented: `useRuntimePaths` puts the run in the database `resume` opens, and a driver runs a two-task plan through real `resume`.

**Done when:** the spec's acceptance criteria pass in `pnpm run test:unit`, including the mutation variants, and `pnpm run done` is green.
