# Critic Review & Deterministic Verification (`review/`)

Heterogeneous adversarial critic review (`spec`, `plan`, `code`, `qa`), uncommitted git tree review generations, compact test excerpt extraction, and deterministic preflight verification.

Host `integrationDiagnostics.testFailure` accepts a closed failing diagnostic with sorted implementation paths, a test file, candidate tree SHA, and failed argv. Classification alone does not authorize repair; eligible legacy plans additionally require a bound failure, scope and budget checks, and explicit operator approval.

## Key Files & Entrypoints

- `review/agent-review.ts` — Standalone critic CLI (`agent-review --phase <spec|plan|code|qa> --author-vendor <vendor>`).
- `review/critic-gate.ts` & `review/critic-budget.ts` — Graph-node critic runners (`spec`, `plan`, `qa`), round caps, and `attemptKey` / `artifactHash` deduplication.
- `review/critic-review.ts` & `review/author-vendor.ts` — Heterogeneous `CriticReviewAdapter`, vendor exclusion resolution, and surrogate-pair-safe prompt truncation (`sliceSafe`).
  Trusted QA callers can supply `testExcerpts` packed from the approved case list
  when the criterion prose references other tests. The adapter still enforces the
  configured prompt budget and reviewer exclusion.
- `review/critic-input-packing.ts`, `review/critic-prompt.ts` & `review/excerpt-extractor.ts` — Rubric loading (`.agents/review-rubrics/*.md`), 24 KB / 1,000-line context ceiling, secret stripping, and compact test assertion excerpt packing.
- `review/critic-report-store.ts` & `review/citation-verifier.ts` — Report persistence under `tools/.review/<run-id>/` and finding citation checks.
- `review/review-generation.ts`, `review/review-execution.ts` & `review/semantic-review-evidence.ts` — Uncommitted tree materialization (`git write-tree`), scope fingerprints, and adversarial semantic review validation.
- `review/verifier.ts` & `review/failure-packet.ts` — Deterministic host verification (`verify.argv` via `host/verify-runner.ts` and `host/verify-config.ts`: `npm test` exit-code default, custom `verify.argv`, or receipt-backed `pnpm run verify:receipt`), 5-point evidence binding, and sanitized failure-packet construction. On a failed verify, the packet keeps snippets only; the result's `sanitizedOutput` retains full redacted output for control predicates, including missing-install retry. The last 64 KiB is stored as a `failure-raw-output` artifact, surfaced as `rawOutputArtifact`.

## Core Invariants

1. **Reviewer-Vendor Heterogeneity (`critic-review.ts`, `author-vendor.ts`):**
   - The critic model's canonical vendor must strictly differ from every vendor that materially authored the artifact (`excludedVendors`).
   - `spec` and `plan` exclude the host author vendor; `code` and `qa` derive all successful `implementer`, `repairer`, `cleaner`, and `hardener` vendors from the runtime ledger.
   - Matching or unknown vendors fail closed with `IDENTICAL_REVIEWER_VENDOR` or `AUTHOR_VENDOR_UNKNOWN`.

2. **Graph Critic Placement vs Standalone Code Phase (`critic-gate.ts`):**
   Critic review is an evidence layer, not merge trust; canonical local done remains the host verification gate configured in `.agents/sdlc-host.json` (`verify.argv`—defaulting to `npm test` in `1.3.0` exit-code mode or receipt-backed `pnpm run verify:receipt` with `status=OK canonical=true`; see [`../host/README.md`](../host/README.md)).

   | Phase | Surface | Cap | Behavior |
   |---|---|---|---|
   | `spec` | Graph node (before `SPEC_APPROVED`) | $\le 2$ per approval attempt (`spec:<n>`) | Audits draft against `.agents/review-rubrics/spec.md`; residual P1s attach to the human approval packet. Never writes `approvedSpecHash`. |
   | `plan` | Graph node (before worktree creation) | $\le 2$ per envelope (`plan:<approvedPlanPolicyHash>`) | Audits runtime `taskPlanHash` against `.agents/review-rubrics/plan.md` before `taskPlanFrozen`; residual P1s trigger HITL (`accept_residual` / `reauthorize` / `cancel`). |
   | `qa` | Graph node (after green preflight & AC coverage) | $1$ per `approvedSpecHash` | Packs frozen ACs, compact test excerpts, and preflight log excerpts against `.agents/review-rubrics/qa.md`. Never executes test suites. |
   | `code` | Standalone CLI only (`agent-review --phase code`) | $1$ per generation/artifact | Never invoked from a graph node; runs on-demand for working-tree or staged diffs. |

### Checkpoint-evidence v2 plans

The explicit `checkpoint-evidence-v1` policy on a valid task-plan v2 opts into a separate QA contract; a missing policy keeps the legacy behavior above. Checkpoint QA is keyed to the exact approved spec, frozen plan, checkpoint kind, slice (when applicable), and candidate tree:

- Slice reviews use `qa:<specHash>:<planHash>:slice:<sliceId>:<treeSha>`. They require a verified slice closure and its exact receipt-backed obligation evidence, but do not require final canonical preflight.
- Final reviews use `qa:<specHash>:<planHash>:final:<treeSha>` and require canonical preflight for that same tree.
- A prior QA review is reusable only for the same attempt and artifact. Legacy “any QA review means skip” reuse does not apply.
- An accounted interrupted dispatch stays charged. A retry uses a distinct dispatch identity and consumes another existing review slot; it never resets candidate, logical, physical, or token allowances. Unresolved reservations still block dispatch until reconciled.
- The bounded adequacy packet contains scoped obligations, excerpts of the obligated test cases, any declared implementation source that is not one of those test files, and normalized outcomes/capabilities from current, non-invalidated passing receipts. A cited case with no excerpt fails that case by id. Missing, invalidated, failed, or incomplete receipt evidence is insufficient; the 24 KB / 1,000-line ceiling is unchanged.
- A P1 citing a declared implementation path may trigger one persisted, budgeted follow-up retrieval of its exact cited line range. Requests are restricted to obligation implementation paths and the response is capped by the remaining candidate packet budget. Request/response artifacts and the follow-up reservation are visible in quality status.
- Initial packet accounting includes actual source lines, not just serialized JSON lines. Both initial and follow-up source reads reject symlinks in parent directories as well as the final path.
- Non-final QA checkpoints are reviewed against their own obligations only (`qa-slice-scope.ts`): the critic prompt lists those obligations and states that other slices are out of scope. The final checkpoint keeps the whole goal.
- Review admission reserves and charges the persisted quality budget. Insufficient evidence, exhausted admission, unavailable review, or unresolved P1 findings block the checkpoint and record a quality-review interrupt. Coverage failure/error also records `AC_COVERAGE_FAILED` and offers correction approval before QA; deterministic coverage failures cannot be refuted. These outcomes cannot proceed to commit, push, or PR; the final delivery guard rechecks exact candidate coverage and QA before every delivery entry point.
- `qa-resources.ts` narrows each initial/follow-up governor dispatch using remaining physical calls and input/output tokens (`maxPhysicalAttempts`, `maxPromptTokens`, `maxCompletionTokens`). Dispatch identity and ceilings are durable with reservation. Restart settles abandoned reservations from terminal governed accounting, or charges their full frozen allowance when accounting is unprovable; a fresh charged slot may run only within remaining capacity. Historical reservations without a provable ceiling halt for operator reconciliation, not generic budget exhaustion. Replay never charges twice. Synthetic fixtures consume logical capacity even without provider tokens.

Checkpoint review remains evidence, not merge trust: the candidate must still pass the deterministic final verifier and the authorization envelope controls allowed Git operations.

3. **Prompt Ceilings, P1 Derivation & Provider Exhaustion (`critic-input-packing.ts`):**
   - Assembled critic prompts are capped at $\le 24\text{ KB}$ and $\le 1,000$ lines (`INPUT_OVERSIZED`).
   - The plan-critic document cites `taskPlanHash` and an obligation index rather than embedding `evidenceObligations`.
   - Report status is derived strictly from whether any P1 finding exists (`hasP1`), ignoring subjective model status fields.
   - `excerpt-extractor.ts` keeps every assertion call (each line $\le 240$ chars, including lines after an unclosed `expect(` or `assert(`) while the pack fits. An 80-line per-file soft cap and the 24 KB / 1,000-line ceiling drop extra assertions down to the first, then prioritize oracle files and uncited ACs before evicting tests.
   - In legacy graph runs, exhausted provider routes record a `CRITIC_REVIEW_FAILED` advisory and continue; budget, policy, and contract errors remain blocking. New-policy QA blocks instead.

## Standalone CLI Usage

```bash
agent-review --phase spec --target docs/specs/my-spec.md --author-vendor anthropic
agent-review --phase plan --target docs/specs/my-plan.md --author-vendor openai
agent-review --phase code --author-vendor google --scope packages/example-service
agent-review --phase code --author-vendor google --staged
agent-review --phase qa --target test/suite.ts --test-output test.log --author-vendor anthropic
```
