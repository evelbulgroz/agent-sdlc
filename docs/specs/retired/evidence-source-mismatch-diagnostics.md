# Intent

Status: retired 2026-12-08 (implemented on `7a8a261`). This file is no longer a `check-spec` goal.

## Goal

Give implementers and operators actionable, source-bound diagnostics when a command evidence report contains a requested acceptance case in the wrong test file or with the wrong criterion tags. Preserve the existing fail-closed evidence decision while carrying validated mismatch details from report reconciliation through checkpoint feedback, durable failure evidence, and operator-shell status.

The motivating host run was `2026-12-06-strength-e1rm-02-session-history`. Its obligation manifest bound AC-04.1 and AC-05.1 through AC-05.3 to `e1rm-session-write.spec.ts`, but the failed candidate placed those tests in `session.use-cases.spec.ts`. The evidence operation recorded `evidence-port: REPORT_SOURCE_MISMATCH`; the implementer and terminal status received only a generic evidence failure and could not identify the expected source.

## Non-goals

- Changing source matching, granting credit to tests in another file, moving host tests, changing frozen obligations, or altering acceptance criteria.
- Adding automatic repairs, additional retries, new continuation actions, or recovery of the motivating halted run.
- Generalizing all evidence errors, exposing raw reports or arbitrary exception text, or adding model calls.
- Changing the host specification workflow or requiring existing tests when checking a draft.
- Reimplementing the separate retired spec `docs/specs/retired/failed-evidence-returns-the-case-text.md`, which covers assertion-message propagation and failed-operation reuse rather than structural source mismatches.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- acceptance/
- cli/
- host/
- policy/contracts/
- workflow/quality-checkpoints.ts
- workflow/quality-checkpoints.spec.mjs
- execution/

## Invariants and constraints

- Source identity remains the exact tuple of repository-relative test file, criterion ID, and case ID. A same-case test in another file cannot discharge the requested obligation.
- Preserve `REPORT_SOURCE_MISMATCH` as the typed reason. Generic `evidence-failed` may remain the outer task category, but must not be the only available diagnostic.
- Add a closed, bounded structured diagnostic with the mismatch code, obligation IDs derived from the frozen request, expected source tuple, and observed same-case source candidates. Each expected tuple's obligation ID is `EvidenceObligation.obligationId`, not its case ID; retain all applicable request obligations when a tuple is shared. Do not recover these fields by parsing exception messages.
- Expected identity and obligation IDs come only from the validated request. Observed identity comes only from parsed report rows and is untrusted until separately validated; it cannot change selectors, authorization, receipts, or continuation.
- An observed candidate includes validated relative file, criterion IDs, and case IDs where available. Its closed source-problem codes are `FILE_MISSING`, `FILE_INVALID`, `CRITERION_MISSING`, `CRITERION_AMBIGUOUS`, and `CASE_AMBIGUOUS`; its `problems` field is a sorted array of all applicable codes, so a row can include both `FILE_INVALID` and `CRITERION_AMBIGUOUS`. Omit unavailable fields rather than inventing identities. A candidate must carry the requested well-formed `@case` token; a row without it is not a same-case candidate and remains absent for that case, while multiple distinct case tags yield `CASE_AMBIGUOUS`. Treat a file containing any C0 or C1 control character (U+0000–U+001F or U+007F–U+009F) as `FILE_INVALID` even if `RelPath` accepts it. Never expose an absolute path, traversal path, control characters, arbitrary test title, failure message, source code, or raw report row.
- Define `MAX_SOURCE_MISMATCH_DIAGNOSTIC_BYTES = 4096` for the UTF-8 bytes of the canonical JSON representation of the structured diagnostic, including codes and omitted counts. This is a new structured-field bound, matching the existing default `maxDiagnosticBytes` for the separate operator diagnostic string; it does not change that configurable string limit or the sibling 500-character case-message limit. Sort expected tuples lexicographically by the unsigned UTF-8 bytes of each field in order: file, criterionId, caseId, then obligationId. Sort and deduplicate observed candidates deterministically and deduplicate expected tuples, retain at most 16 expected tuples and 8 candidates per tuple, then drop retained tuples from the greatest expected key until the complete diagnostic fits the byte ceiling. Omitted expected-tuple counts include both cuts; per-tuple candidate counts include the candidate count cut. If even one tuple cannot fit, retain no tuples and report the total omitted count; never emit oversized or partial unsafe values.
- Preserve report exit reconciliation, duplicate detection, qualified report checks, artifact pinning, candidate bindings, and all existing retry ceilings. Normal reconciliation checks exit contradiction first, then processes requested tuples in their existing selection order: the first tuple with either excess duplicates or a same-case source mismatch determines the structural code. Collect diagnostics only if that decision is `REPORT_SOURCE_MISMATCH`; do not let collection change the decision. Structural source mismatches remain non-retryable at the command adapter layer.
- Fresh command runs have a second structural decision after an exit contradiction: `structuralBesideContradiction` can rewrite the reason to `REPORT_SOURCE_MISMATCH`; carry the same validated details there and do not retry. The recorded-report path does not perform that rewrite: a contradictory recorded report remains `REPORT_EXIT_CONTRADICTION` with no source diagnostic.
- A mismatch discharges no affected obligation. Diagnostic storage is separate from accepted evidence and cannot manufacture a successful case result.
- If an adapter supplies a malformed, untrusted, or request-inconsistent diagnostic for `REPORT_SOURCE_MISMATCH`, omit the diagnostic key entirely and retain `failureReason: REPORT_SOURCE_MISMATCH`; do not throw a new validation error that replaces the typed reason with `invalid-evidence`.
- Carry details with the original operation/checkpoint and candidate binding. Later source edits, cached attempts, or another task's report must not overwrite the recorded diagnostic for the failed candidate.
- Keep new serialized fields optional for older records and omit the diagnostic key entirely when absent, not `null` or an explicit undefined property. `InvocationRecordSchema` is strict; canonical hashing retains `null`, and the receipt's `invocationRecordHash` is `sha256(invocation)`. Readers accept old records without the field, whose canonical form and hash remain unchanged; new details participate in the owning record's normal hashing rather than being retroactively inserted into prior records.
- Implementation uses repository-native `.ts` imports, no new dependencies, and files within 500 lines and 20,480 UTF-8 bytes. Decompose implementation tasks before execution; this draft does not authorize an engine run or Git operations.
- Before adding execution feedback, extract existing behavior from `execution/minimal-executor.ts` and `execution/task-executor.ts` into dedicated helper modules to create headroom without changing behavior. Keep moved symbols exported from their original modules so existing imports and executor specs remain unchanged. Put new host and executor regression tests in separate spec files, not the near-ceiling existing specs; preserve all existing assertions. Similarly extract human status formatting if needed to keep every touched file within both ceilings.
- `execution/task-executor.ts` is in `FIXED_PLANNING_FILES` and changing it stales the current canary receipt through `boundedPlanningHash`. Do not use `--skip-canary`; any later required qualification is an operator-controlled step, not authorization to merge the canary worktree.

## Public contract impact

Add optional typed source-mismatch diagnostics to the command evidence failure path, persisted checkpoint/task failure metadata, and operator-shell JSON status. Existing consumers that read failure codes or continuation remain supported. Human-readable checkpoint feedback and shell diagnostics render a concise expected-versus-observed summary from those validated fields. Do not add fields to successful case results or change success receipts.

## Acceptance criteria

1. AC-01: Wrong-source evidence identifies the requested and observed identities. Given an obligation for AC-04.1 in `pkg/src/e1rm-session-write.spec.mjs` and a passing report row tagged AC-04 and AC-04.1 in `pkg/src/session.use-cases.spec.mjs`. Then reconciliation rejects the report with REPORT_SOURCE_MISMATCH and structured details identify the request-derived obligation ID, expected tuple, and observed tuple without discharging that obligation. Cases: AC-01.1: wrong-file mismatch identifies both tuples; AC-01.2: Given the same case ID in the expected file with a different criterion ID. Then the mismatch identifies the expected criterion and the observed criterion without accepting the row.
2. AC-02: Malformed source identities remain safe and informative. Given a same-case report row with a missing file, invalid file, or ambiguous criterion or case tags. Then the rejected report includes a typed reason for the unavailable or ambiguous observed identity without exposing unsafe report values. Cases: AC-02.1: missing file is represented explicitly; AC-02.2: absolute paths, traversal paths, and control characters are not exposed; AC-02.3: ambiguous tags are represented explicitly.
3. AC-03: Command and host evidence boundaries retain validated mismatch details. Given a command report rejected for a source mismatch. Then the local command runner and host evidence operation preserve the typed reason and structured details in a failed result bound to that operation and candidate, with no discharged obligations. Cases: AC-03.1: newly produced report failure retains details; AC-03.2: Given the same report is scored through the recorded-report path. Then that path retains equivalent details; AC-03.3: Given an untrusted or malformed diagnostic payload with failureReason REPORT_SOURCE_MISMATCH. Then the host omits the diagnostic key, retains that failureReason and failed evidence decision, and does not persist arbitrary fields.
4. AC-04: Implementer checkpoint feedback names the misplaced case. Given a source mismatch during checkpoint verification while an existing source-edit iteration remains available. Then the next implementer feedback names the obligation and case, expected file, and observed valid file or typed source problem, retains the operation binding, and does not increase the source-edit budget. Cases: AC-04.1: the checkpoint `error.message` contains the validated expected-versus-observed summary and structured fields remain in metadata, so retry feedback contains the summary instead of only generic unmet obligations; AC-04.2: Given the final allowed iteration fails with the mismatch. Then the executor's failed result and transcript retain the diagnostic without granting another iteration.
5. AC-05: Operator status exposes the same failure diagnosis. Given a task terminates because its checkpoint report has a source mismatch. Then shell status and the terminal failure summary identify the mismatched obligation, expected source, and observed valid source or typed source problem from persisted failure metadata while keeping the existing failed state and continuation. Cases: AC-05.1: halted-run JSON and human-readable output expose the diagnosis; AC-05.2: Given an older failure record has no structured details. Then status remains readable and uses its existing failure reason without inventing source identities.
6. AC-06: Diagnostics remain deterministic and bounded. Given a report with repeated same-case rows and more mismatches or observed candidates than the diagnostic limits. Then the failure diagnostic is deduplicated, deterministically ordered, bounded to 16 expected tuples, 8 observed candidates per tuple and 4096 canonical JSON UTF-8 bytes, and reports omitted counts. Cases: AC-06.1: repeated and reordered rows produce equivalent diagnostic content; AC-06.2: oversized candidate collections and byte-limit tuple cuts are bounded with explicit omitted counts.
7. AC-07: Existing evidence decisions remain unchanged. Given valid source matches, absent cases, duplicate requested identities, or contradictory report exits. Then those inputs retain their existing pass, not-run, duplicate rejection, or exit-contradiction decision and retry classification without source diagnostics granting credit to another identity. Cases: AC-07.1: valid matches and absent cases retain their outcomes; AC-07.2: Given a noncontradictory report where an earlier selected tuple has a mismatch and a later selected tuple has excess duplicates. Then the code remains REPORT_SOURCE_MISMATCH, while reversing their selection order yields REPORT_DUPLICATE_IDENTITY. A normal contradictory exit remains REPORT_EXIT_CONTRADICTION, and the fresh-run structural rewrite and recorded-report exception follow the constraints above without retrying a structural mismatch; AC-07.3: Given a later candidate moves the case into the correct file. Then its new evidence can pass while the earlier failed candidate's stored diagnosis remains unchanged.

## Failure defenses

- Treat reports and adapter-supplied diagnostic payloads as untrusted; validate before persistence or prompt rendering, and never include raw error text as a durable typed reason.
- Preserve a useful mismatch record even when no per-case result can be accepted; a structural report rejection must not become an unexplained empty case list.
- Distinguish genuinely absent cases from same-case rows with incompatible sources. Do not label a missing row as a wrong-file match.
- Attribute every rendered mismatch to the frozen obligation and failed candidate; never use a later worktree scan as evidence of where the failed report came from.
- Diagnostic persistence or formatting failures must not turn rejected evidence into a successful task or introduce a new automatic retry.

## Verification plan

- Add diagnostic-builder regressions in `acceptance/source-mismatch-diagnostic.spec.mjs` for missing and unsafe files, ambiguous tags, multiple simultaneous problem codes, deterministic ordering, and truncation.
- Add source-selection regressions in `acceptance/source-case-selection.spec.mjs` for wrong file, wrong criterion, no requested case tag, and mixed duplicate/mismatch selection order. Use literal expected identities from synthetic fixtures, not private host data.
- Exercise both fresh and recorded report paths in `cli/local-evidence-spawn.spec.mjs` and `cli/source-command-evidence.spec.mjs`; verify typed details survive the broker/host boundary with failed receipts and no discharged obligations.
- Add executor and task-checkpoint regression tests proving actionable feedback before exhaustion and retained details after exhaustion. Test JSON `tasks[].failureMetadata`, human-readable status, and both CLI and shell-watch halt summaries using the persisted task failure, not quality-closure cases; continuation remains unchanged.
- Add negative tests for forged obligation IDs, malformed diagnostic fields, newline and other control characters, legacy records and their unchanged invocation hashes, candidate isolation, mixed duplicate/mismatch selection order, and contradictory exits in both fresh and recorded paths. Each acceptance case has a distinct asserting test tagged with its exact `@ac` and `@case` identifiers.
- Run targeted existing Node test files during implementation, then the package done bar: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`. Mechanically check touched files against the repository navigability ceilings.
- Before execution, validate this draft through `shell start` without confirmation and author sibling task and product-obligation manifests as required by the executing host. Do not increase prompt, task, or model ceilings to fit the change.

## Unresolved questions

_None_

## Assumptions

- The fix is implemented in the standalone agent-sdlc repository, not the fitness-app host.
- Coordinate shared edits to `host/evidence-port.ts` and `workflow/quality-checkpoints.ts` with `docs/specs/retired/failed-evidence-returns-the-case-text.md`; preserve its existing behavior and tests rather than replacing its case-message mechanism with source diagnostics.
- The observed host run is motivation and reproduction evidence only; its artifacts and worktrees are not modified or imported into engine tests.
- Structured failure details are an additive observability change, not authorization to repair or resume a halted run.
