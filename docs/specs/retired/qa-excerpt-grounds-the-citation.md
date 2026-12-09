# Intent

Status: retired 2026-12-08 (implemented on `aa09c3b`, with excerpt support on `655994a`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

A QA finding is grounded only when its evidence quote occurs in the cited lines. The QA prompt reserves the obligated `it` or `test` callback, including setup lines such as `mockClear()`, and shrinks the specification summary to stay within 24576 bytes. A missing callback, a callback with no assertion, or a callback longer than 24576 bytes throws `INPUT_OVERSIZED` before a model call.

Fitness-app run `2026-11-28-conditioning-delete-cleanup-2` recorded QA findings against `apps/frontends/fitnessapp-pwa-frontend/e2e/session-actions.spec.ts` with `lineRange` `1-2` and evidence `(none)`. `verifyFindingGrounding` returned `groundingVerified` true because those lines exist. The test body from line 4 is the Device source dialog, the absent Data sources dialog, and the focus return. Run `2026-11-27-conditioning-delete-menu` assembled a QA prompt of 31056 bytes, 83 lines, 0 files, and 0 tests. Run `2026-11-26-conditioning-delete-port-3` quoted `toHaveBeenCalledTimes(1)` and called the second call divergent. The landed test calls `mockClear()` between the two expects, and the assertion-only excerpt dropped that line.

## Non-goals

- Do not raise the 24576-byte prompt ceiling, the 1000-line prompt ceiling, or `PLAN_DOCUMENT_MAX_BYTES`.
- Do not change `packSpecDocument`.
- Do not change `assessSemanticFindings`. It already compares the evidence text with the cited lines.
- Do not resume run `2026-11-28-conditioning-delete-cleanup-2`.
- Do not re-specify the package-e2e skip landed in `3115787`.
- Do not put `evidenceObligations` back into the plan critic document. That omission landed in `e95e270`.
- Do not change the `Obligated case ${caseId} has no excerpt` error thrown by `quality-evidence-packing.ts`.

## Owning context

`review/citation-verifier.ts` in agent-sdlc.

## Touched surfaces

- review/citation-verifier.ts
- review/citation-verifier.spec.mjs
- review/obligation-case-excerpt.ts
- review/obligated-callback-excerpt.spec.mjs
- review/critic-prompt.ts
- review/qa-prompt-budget.spec.mjs

## Invariants and constraints

- A symbolic citation such as `plan` stays `groundingVerified` true with no filesystem check. The test title `verifyFindingGrounding does not filesystem-check a symbolic/document-level citation (e.g. plan-phase "plan")` stays.
- An unparseable `lineRange` such as `throughout` stays `groundingVerified` true with no quote check when the file exists. The test title `verifyFindingGrounding does not block on an unparseable lineRange when the file exists` stays, including its evidence text `grounded but vague range`.
- A missing file and an out-of-bounds range stay `groundingVerified` false. Those two existing titles stay. The quote check does not run for them.
- The test title `verifyFindingGrounding accepts a real file with an in-bounds line range` stays. Its evidence changes from `grounded` to `line 10`, which is present in the cited lines, and `groundingVerified` stays true with `groundingReason` null.
- For a parsed in-bounds range, `groundingVerified` is true only when the trimmed evidence is non-empty, is not exactly `(none)`, and either the cited line text contains the evidence or the evidence contains the cited line text. Otherwise `groundingVerified` is false and `groundingReason` contains `quote-not-in-cited-lines`.
- `excerptObligatedCases` returns the `it` or `test` callback whose title cites the case id, including setup lines. It does not pass that callback through the assertion-only shrink in `extractTestExcerpts`. A callback with no `expect(` and no `assert` yields an empty excerpt so the existing no-excerpt error still fires.
- The test title `extractTestExcerpts emits (no assertion lines) for tests without assertions (AC-05)` stays. Non-obligated extraction still emits `(no assertion lines)`.
- `review/excerpt-extractor.ts` is 499 lines on 2026-11-28. This change does not add lines to that file.
- When phase is `qa` and an acceptance-criterion string contains a `AC-NN.N` case id, `buildPhasePrompt` reserves those callbacks before the specification summary. Byte length is UTF-8, `Buffer.byteLength(text, 'utf8')`. A callback longer than 24576 bytes throws `INPUT_OVERSIZED` and is not truncated. Otherwise each callback is shortened to the remaining reservation budget. The budget starts at 8192. Callbacks are taken in the order their case ids appear in the acceptance-criterion strings. The reserved block is those excerpts joined by one U+000A when more than one excerpt is present, and its UTF-8 length is at most 8192. The summary is shortened only after that block is fixed, until the prompt is at most 24576 bytes, or the call throws.
- Split a callback on U+000A. A line does not include the separator. Classify a line as title when it contains `@case` plus that case id, as assertion when it is not a title and it contains `expect(` or `assert`, and as setup otherwise, including `mockClear()`. If the callback fits the remaining budget, keep every line. Otherwise keep every title line and every assertion line. If those lines joined in source order by U+000A exceed the remaining budget, throw `INPUT_OVERSIZED` naming the case id and return no prompt. Then walk setup lines from top to bottom and keep a setup line only when the kept lines, joined in source order by U+000A, stay within the remaining budget. Omit a setup line that does not fit. Do not split a line. Do not insert an ellipsis or a placeholder. Emit kept lines in source order joined by U+000A, with no trailing U+000A.
- The AC-04.2 callback is five lines joined by U+000A and no trailing U+000A. Line 1 is `test("@ac AC-04 @case AC-04.2 budget", () => {`. Line 2 is `mockClear();`. Line 3 is only `c` characters. Line 4 is `expect(1).toBe(1);`. Line 5 is `});`. Line 3 is long enough that the callback is 9000 UTF-8 bytes. The reserved excerpt keeps lines that fit and omits line 3 whole.
- When the acceptance criteria contain no `AC-NN.N` case id, `buildPhasePrompt` keeps today's assembly. The test title `@ac AC-02 @case AC-02.1 @case AC-02.2 one byte over the packing ceiling reports the byte count and the exact ceiling is accepted` stays, and 24577 bytes still throws `INPUT_OVERSIZED` with `metadata.byteCount` 24577.
- `review/critic-prompt.ts` is 393 lines and 12952 bytes on 2026-11-28. `review/critic-prompt.spec.mjs` is 435 lines. New prompt tests go in `review/qa-prompt-budget.spec.mjs`. Each touched file stays at or under 500 lines and 20480 bytes.
- `verifyFindings` still partitions on `groundingVerified`. This change does not drop unverified findings inside `verifyFindingGrounding`.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. A QA finding whose quote is absent from the cited lines is unverified and stays out of severity scoring, which is the existing partition.

## Acceptance criteria

1. AC-01: An in-bounds citation is grounded only when the quote occurs in the cited lines. Given a file whose lines include `line 10` and a finding with `lineRange` `10-20`. Then evidence `line 10` is `groundingVerified` true, evidence `grounded` is `groundingVerified` false with `groundingReason` containing `quote-not-in-cited-lines`, and evidence `(none)` on a two-line import file with `lineRange` `1-2` is `groundingVerified` false. Cases: AC-01.1: evidence `line 10` is grounded; AC-01.2: evidence `grounded` is not grounded; AC-01.3: evidence `(none)` on import lines `1-2` is not grounded.
2. AC-02: The obligated callback keeps the setup line that clears the mock. Given a source whose test title cites `@case AC-02.1` and whose callback calls `mockClear()` and then `expect(port.deleteLog).toHaveBeenCalledTimes(1)`. Then `excerptObligatedCases` returns text that contains `mockClear()` and `toHaveBeenCalledTimes(1)`, and the text contains `@case AC-02.1`. Cases: AC-02.1: both the `mockClear()` line and the expect line are in the excerpt.
3. AC-03: A QA prompt without a usable obligated callback throws before it returns text. Given phase `qa`, an acceptance criterion that contains case id `AC-03.1`, and no touched file whose callback cites that case id. Then `buildPhasePrompt` throws `INPUT_OVERSIZED`, the message contains `excerpt-has-no-assertion` and `AC-03.1`, and no prompt string is returned. Cases: AC-03.1: the missing callback throws and names `AC-03.1`; AC-03.2: Given the touched callback cites `AC-03.2` and its body has no `expect(` and no `assert`. Then the same error names `AC-03.2`; AC-03.3: Given one callback that cites `AC-03.3` and whose body is 24577 `c` characters plus `expect(1).toBe(1)`. Then the error is `INPUT_OVERSIZED` and the message names `AC-03.3`.
4. AC-04: The obligated callback is reserved and the specification summary shrinks to the ceiling. Given phase `qa`, a specification summary of 30000 `s` characters, an acceptance criterion that contains case id `AC-04.1`, and one touched callback under 8192 bytes that contains `mockClear()` and `expect(1).toBe(1)`. Then the returned prompt is at most 24576 bytes, the prompt contains `mockClear()`, and the prompt contains fewer `s` characters than the supplied summary. Cases: AC-04.1: the summary shrinks, the callback stays, and the prompt fits; AC-04.2: Given the 9000-byte callback defined in the invariants. Then the reserved excerpt is at most 8192 UTF-8 bytes, contains `@case AC-04.2`, `mockClear()`, and `expect(1).toBe(1)` in that source order, contains exactly four `c` characters, ends with the closing line, the prompt contains no run of 64 `c` characters, and the prompt is at most 24576 bytes.

## Failure defenses

- Returning `groundingVerified` true for evidence `grounded` when the cited lines are `line 10` through `line 20` is not a success.
- Returning `groundingVerified` true for evidence `(none)` on import lines is not a success.
- Applying the quote check to `lineRange` `throughout`, or to a symbolic file value `plan`, is not a success.
- Letting an in-range quote override an out-of-bounds range is not a success.
- Dropping `mockClear()` while keeping `toHaveBeenCalledTimes(1)` is not a success.
- Returning a QA prompt of specification text when the criterion names a case id and no callback cites it is not a success.
- Shrinking or dropping the reserved callback in order to fit the specification summary is not a success.
- Splitting the AC-04.2 filler line, or dropping `mockClear()` or `expect(1).toBe(1)` while keeping filler, is not a success.
- Changing the existing 24577-byte spec-phase ceiling test is not a success.
- Adding lines to `review/excerpt-extractor.ts` is not a success.

## Verification plan

- `review/citation-verifier.spec.mjs` proves AC-01. The in-bounds title stays and its evidence becomes `line 10`. New titles cite `@ac AC-01` and exactly one of `@case AC-01.2` and `@case AC-01.3`. AC-01.1 is the updated in-bounds test, retitled only by adding `@ac AC-01 @case AC-01.1` if the current title has no case tag. The current title's wording `verifyFindingGrounding accepts a real file with an in-bounds line range` stays in the title.
- `review/obligated-callback-excerpt.spec.mjs` proves AC-02 with one title citing `@ac AC-02 @case AC-02.1`.
- `review/qa-prompt-budget.spec.mjs` proves AC-03 and AC-04. Each title cites one `@ac` and exactly one `@case`.
- `review/critic-prompt.spec.mjs` still proves the existing 24576 and 24577 byte ceiling.
- Exception to the package done bar: this spec has no task manifest, so there is no `verificationCommand` argv to widen. This host has no `commandPolicy.repositoryScripts`, and execution allows an unfiltered `pnpm run` argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a single task argv, and this change does not add a host repository script.

## Unresolved questions

_None_

## Assumptions

- On 2026-11-28, `verifyFindingGrounding` returns `groundingVerified` true for any real file whose parsed range is in bounds, without reading the evidence string. The in-bounds unit test uses evidence `grounded`, and the file lines are `line 1` through `line 60`, so `grounded` is not in the cited lines.
- `excerptObligatedCases` already slices the callback, then `extractTestExcerpts` keeps lines that match `expect(` or `assert`. `valueSupplies` keeps a binding that feeds an assertion, not a `mockClear()` call.
- The menu QA interrupt measured 31056 bytes, 83 lines, 0 files, and 0 tests. `buildPhasePrompt` reports that shape when `touchedFiles` is empty. The cleanup-2 QA evidence string was the token `(none)` on line range `1-2`.
- `BuildPhasePromptOptions.obligations` carries criterion ids and a document hash, not case ids. Case ids are parsed from the acceptance-criterion strings. Criteria that contain no `AC-NN.N` id do not enter the new reservation.
- `review/critic-gate.ts` is 486 lines and `review/critic-review.ts` is 473 lines. This spec does not edit them. The QA node already passes `acceptanceCriteria` and touched file contents into `buildPhasePrompt`.
