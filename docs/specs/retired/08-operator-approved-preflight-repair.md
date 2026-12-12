# Intent

Status: retired 2026-12-12 (implemented on `1ba5324`). This file is no longer a `check-spec` goal.

## Goal

Provide a bounded, operator-approved continuation when integration verification fails on an actionable issue inside the run's already authorized scope. Preserve the failed candidate and evidence, route repair to an authorized implementation task, and rerun the failed gate without silently restarting or weakening the run.

## Non-goals

- Automatic repair or retry of a failed preflight.
- Changing the approved specification, frozen task plan, evidence obligations, or run authorization.
- Expanding authorized packages, paths, operations, repair budgets, or quality policy.
- Repairing high-risk or out-of-scope paths through this continuation.
- Replacing the existing checkpoint-quality correction flow or infrastructure retry behavior.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- review/integration-diagnostics.ts
- review/preflight-test-failure.spec.mjs
- host/verify-runner.ts
- host/verify-receipt-freshness.ts
- review/verifier.ts
- review/preflight-test-failure-verifier.spec.mjs
- policy/contracts/host-invocation-schema.ts
- policy/contracts/preflight-repair-card.spec.mjs
- cli/correction-reply.ts
- cli/preflight-repair-card.ts
- cli/preflight-repair-card.spec.mjs
- cli/preflight-repair-reply.ts
- cli/continuation.ts
- cli/host-invocation.ts
- cli/status-integration-failure.ts
- cli/shell-driver.ts
- cli/commands/resume.ts
- cli/preflight-repair-resume.spec.mjs
- workflow/preflight-gate.ts
- workflow/preflight-repair-offer.ts
- workflow/preflight-repair-offer.spec.mjs
- workflow/preflight-repair-resume.ts
- workflow/preflight-repair-decision.ts
- workflow/preflight-semantic-repair.spec.mjs
- workflow/preflight-repair-verifier.ts
- workflow/preflight-repair-apply.ts
- workflow/preflight-repair-apply.spec.mjs
- workflow/quality-correction-runner.ts
- workflow/quality-correction-closures.ts
- workflow/preflight-quality-repair-basis.ts
- workflow/preflight-quality-repair-basis.spec.mjs
- workflow/preflight-quality-repair-stage.ts
- workflow/preflight-quality-repair-stage.spec.mjs
- workflow/preflight-quality-repair-activate.ts
- workflow/preflight-quality-final.spec.mjs
- workflow/corrected-final-checkpoint.ts
- workflow/nodes/quality-answer.ts
- persistence/quality-corrections.ts
- persistence/quality-correction-invalidation.ts
- persistence/quality-correction-invalidation.spec.mjs
- persistence/quality-preflight-correction.ts
- persistence/quality-records.ts
- persistence/runtime-store.ts
- workflow/node-helpers.ts
- workflow/nodes/review-qa.ts
- execution/preflight-repair-executor.ts
- execution/preflight-repair-executor.spec.mjs
- execution/preflight-repair-reconcile.ts
- execution/preflight-repair-reconcile.spec.mjs

## Invariants and constraints

- Introduce only the host diagnostic category `test_failure` in the closed `integrationDiagnostics` contract: a strict `testFailure` object with `pass: false`, `paths` (nonempty sorted unique repository-relative implementation paths), `testFile` (one repository-relative path), `candidateTreeSha` (40 lowercase hex), and `failedArgv` (nonempty argv array). Compare the latter two to the engine's authorized tree and actual failed argv, not just the host's self-reported values. Validate the complete object and candidate binding; malformed, extra, unsafe, ambiguous, or conflicting diagnostics do not offer repair. A nonzero completed test result with this host assertion is eligible; timeouts, signals, infrastructure failures, contradictory outcomes, and missing candidate binding are not. The assertion does not prove a flaky failure is deterministic; a repeated failure still stops.
- Preserve the host process's normal nonzero exit separately from spawn errors and signals, and require a freshly written, contained regular receipt. Recheck the candidate after failure; a stale receipt or changed candidate cannot bind a semantic-repair diagnostic.
- The new card uses blocked reason `PREFLIGHT_SEMANTIC_REPAIR_PENDING`, projects `continuation.action: "answer"` and offers response actions `approve-preflight-repair` or `stop`. Its immutable binding includes run ID, runtime revision, authorized candidate tree, exact failed argv, diagnostic and failure artifact hash, unique owner task, sorted exact editable paths, and remaining semantic-repair budget. A reply echoes the binding hash and action; stale, replayed, changed-candidate or already-consumed replies are rejected before edits.
- Offer the card only if all paths have exactly one common implementation owner in the frozen plan, belong to that task's original authored write set and the run's allowed package and path prefixes, are not test/oracle, protected or high-risk paths, and a semantic-repair iteration remains. Never use the existing unresolved-owner fallback to widen a task's original write set.
- Preserve existing preflight precedence: the missing-install retry and `HYDRATION_FAILED` handling remain first; a bound quality-checkpoint failure continues through `quality_review`, even when it also carries a valid `testFailure` diagnostic; out-of-scope and infrastructure failures retain their existing halt. Only an otherwise repairable, non-quality preflight with the valid typed diagnostic and all card eligibility conditions above uses `PREFLIGHT_SEMANTIC_REPAIR_PENDING`. Other otherwise repairable non-quality failures, including `collection-failed` without that diagnostic, retain `AUTONOMOUS_REPAIR_RETIRED`. A failure packet classified as `test_failure` alone is not the typed host diagnostic.
- `coverage_floor_regression` retains today's `AUTONOMOUS_REPAIR_RETIRED` deletion card and existing correction implementation; it never enters semantic repair. Existing `quality_review` keeps `refute`, `confirm`, and `approve-correction` unchanged. All other categories and mixed diagnostics escalate without the new card.
- Repair requires explicit operator approval; declining or cancelling leaves the failed candidate and evidence unchanged.
- Approval is single-use, persisted before edits, and consumes one remaining semantic-repair iteration from a durable run/task budget before the implementer starts; interruption or resume never resets or double-spends it. Materialize the failed candidate in a fresh isolated worktree, invoke only the named task with the exact editable paths, and verify captured edits stay within that set. An unchanged candidate or exhausted budget cannot produce success.
- The specification, task plan, obligations, quality policy, and evidence source identities remain frozen.
- The exact failed argv is rerun against the newly captured candidate tree. If it passes, run the declared integration verification against that same tree and apply all existing quality and Git gates. A new failure gets its own candidate-bound artifact; the original failed artifact and card binding are immutable. Repeated failure does not automatically reopen the card or consume another attempt.
- High-risk, ambiguous, malformed, or out-of-scope failures stop for escalation rather than offering correction.

## Public contract impact

Add a distinct operator-shell response card for typed `test_failure` preflight results. Existing coverage deletion, quality review, infrastructure retry and Git approval remain unchanged. Closed diagnostic and host response-choice vocabularies gain the values above; the existing continuation action remains `answer`.

## Acceptance criteria

1. AC-01: An eligible in-scope test failure offers a distinct correction decision. Given a repairable non-quality preflight with a valid `test_failure` diagnostic bound to the candidate and failed command, one authorized implementation owner and budget remaining. Then shell status exposes `approve-preflight-repair` or `stop` bound to the candidate, artifact, command, task, paths and budget. Cases: AC-01.1: the card identifies the failure and repair scope; AC-01.2: Given an out-of-scope path. Then no semantic-repair card is offered; AC-01.3: Given `coverage_floor_regression`. Then the existing deletion card remains unchanged and no semantic-repair card is offered; AC-01.4: Given an authorized `collection-failed` output without a typed `testFailure` diagnostic. Then the halt remains `AUTONOMOUS_REPAIR_RETIRED`; AC-01.5: Given a bound quality-checkpoint preflight failure with an otherwise eligible typed diagnostic. Then the existing `quality_review` path remains in control and no semantic-repair card is offered.
2. AC-02: Repair requires explicit approval and stays within the frozen run. Given an eligible card and an affirmative, matching, unused binding hash. Then only the named task and paths are editable, the frozen hashes stay unchanged, and one remaining iteration is consumed durably. Cases: AC-02.1: approval starts only the authorized repair; AC-02.2: Given a stop response. Then no candidate file changes; AC-02.3: Given exhausted budget. Then no new card or reset is allowed; AC-02.4: Given a stale or replayed binding. Then the reply is rejected before edits.
3. AC-03: A repair is not success until the failed gates pass again. Given an approved repair that changes the candidate. Then the same failed argv and declared integration verification run against the new tree before success. Cases: AC-03.1: the failed command is rerun against the new candidate; AC-03.2: Given a repeated failure. Then the original failure artifact remains stored and the new candidate records its own diagnostic without an automatic retry; AC-03.3: Given both gates pass. Then new candidate-bound evidence is recorded.

## Failure defenses

- A failed preflight must never become success through operator approval alone.
- Approval must not authorize new paths, packages, git operations, or a fresh retry budget.
- A repair must not rewrite or delete the original failed evidence.
- High-risk or ambiguous findings must not be converted into ordinary semantic repair.
- An unchanged candidate or changed verification command must not reuse stale success evidence.

## Verification plan

- Add workflow and operator-shell tests for eligible correction, stop, out-of-scope diagnostics, exhausted budget, changed candidate identity, repeated failure, and successful rerun.
- Cover malformed and mixed diagnostics, multiple owners, high-risk/test paths, stale and replayed replies, interruption after budget consumption, and unchanged trees. Assert existing coverage deletion and quality-review cards are untouched.
- Exercise both sides of the retired `preflight-install-failure-stays-repairable.md` boundary: an authorized `collection-failed` without a typed diagnostic keeps its existing halt; an otherwise eligible non-quality failure with a valid typed diagnostic gets the new card. Preserve the existing install-retry and quality-checkpoint tests and assertions.
- Keep new logic in dedicated helpers, not inline in near-ceiling `workflow/preflight-gate.ts`, `cli/shell-driver.ts`, `cli/human-result.ts`, or `execution/minimal-executor.ts`. Pass `08-operator-approved-preflight-repair.tasks.json` with `--task-plan-file`; no product-obligations file is needed for this host.
- Assert that the frozen plan/spec/evidence hashes are unchanged across correction and that the new evidence references the repaired candidate.
- Preserve existing `quality_review`, infrastructure retry, and final-preflight behavior with focused regression tests.
- Each new test title cites its exact `@ac AC-NN @case AC-NN.N` and asserts the decision and run state.
- `policy/contracts/host-invocation-schema.ts` is in the bounded planning hash. Its change stales canary qualification; do not use `--skip-canary` or merge the canary worktree. Any requalification is a separate operator-controlled step.
- Run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Keep every touched file within the repository's 500-line and 20,480-byte ceilings.

## Unresolved questions

_None_

## Assumptions

- The existing deletion response cannot be reused for semantic repair; the new action and durable budget consumption are separate.
- The existing `verificationPreparation` and candidate-verification flows remain separately governed by their own authorization bindings.
