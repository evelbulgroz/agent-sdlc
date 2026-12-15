# Intent

Status: retired 2026-12-15 (implemented on `3173ee7`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

The final QA critic cites each accepted slice packet by checkpoint id, packet hash, and the criterion ids stored in that packet. It still does not receive the packet's compacted text. A criterion id listed on an `Accepted slice evidence` line was already reviewed, so zero packed assertions are not a GAP for that criterion. An assigned criterion on no such line still takes the zero-citing GAP. A packed assertion that misses or contradicts the Then is still a GAP or DIVERGENT. A slice checkpoint does not emit the citation. A stored packet that yields no criterion id is not coverage: its sources stay in the final packet and it has no citation line.

## Non-goals

- Do not change `PROMPT_MAX_BYTES`, `PROMPT_MAX_LINES`, `PACKET_MAX_BYTES`, `PACKET_MAX_LINES`, `CANDIDATE_MAX_BYTES`, `CANDIDATE_MAX_LINES`, or `CRITIC_MAX_PROMPT_TOKENS`.
- Do not paste an accepted slice packet's `compactedText` into the final critic `testOutput`.
- Do not add `criterionIds` to a `slicePackets` entry. Each entry stays `checkpointId`, `packetHash`, and `sourcePaths`.
- Do not edit `review/qa-slice-scope.ts`, `review/qa-checkpoint.ts`, `review/critic-prompt.ts`, `policy/review-input-budget.ts`, or `review/qa-resources.spec.mjs`.
- Do not put this exception in `qaReviewScope` or `specSummary`.
- Do not add a follow-up retrieval that reads stored compacted text.
- Do not resume a fitness-app run and do not edit a fitness-app product file.

## Owning context

`@evelbulgroz/agent-sdlc`

## Touched surfaces

- review/defaults/protocol/qa.md
- review/final-packet-sources.ts
- review/final-packet-sources.spec.mjs

## Invariants and constraints

- A criterion id is a string matching `/^AC-\d{2,}$/` read from `checkpointEvidence[].criterionId` after `JSON.parse` of the record's `compactedText`. Unparsable text yields no ids. A missing `checkpointEvidence`, or a `checkpointEvidence` that is null, a string, a number, a boolean, or any other non-array, yields no ids. An entry that is null, an array, or not an object is ignored. A `criterionId` that is not a string, or a string that does not match the pattern, is not an id. The ids used on a line are unique and sorted by UTF-16 code unit order.
- `matchingSlicePackets` applies today's hash, path, closure, and revision checks, and it also drops a record that yields no criterion id. `qa-checkpoint.ts` keeps passing that result to `omitSourcePaths` and to `qaCriticTestOutput`, so a dropped record's source paths stay in the final packet.
- `qaCriticTestOutput` applies that same extraction to the `reused` array it receives, including a direct call that did not go through `matchingSlicePackets`. A record that yields no ids is left off the trailer. For checkpoint kind `final` and one or more records that yield ids, it appends a newline, `Accepted slice evidence:`, a newline, and one line per such record in `checkpointId` order. Each line is the checkpoint id, a space, the packet hash, a space, and the sorted unique criterion ids separated by one space. The line does not contain `compactedText`. A final call whose every reused record yields no ids, and every slice call, return the compacted text alone and emit no `Accepted slice evidence:` line.
- The GAP bullet in `review/defaults/protocol/qa.md` is replaced by this exact line, and that line matches no `/AC-\d{2,}/`: `- **GAP:** GAP requires that no packed assertion in the citing tests addresses the Then. Zero citing assertions are a GAP unless the criterion id is on an Accepted slice evidence line. A listed id was reviewed, so absence is not a GAP. An id on no such line still takes that GAP. A packed assertion missing the Then is still a GAP, and a contradiction is still DIVERGENT. Emit at most one row per such AC (Severity P1).`
- The COVERED bullet, the DIVERGENT bullet, the OVERSPEC section, and the representative-quote rules stay as they are. `loadRubric` for phase `qa` still contains `later packed assertion can satisfy the Then when the first assertion does not`, `GAP requires that no packed assertion in the citing tests addresses the Then`, and `representative quote is the packed assertion that addresses the Then rather than the first packed assertion`.
- The tests titled `@ac AC-01 @case AC-01.2 a stored packet with an unaccepted closure stays inlined`, `@ac AC-01 @case AC-01.3 a different current patch hash stays inlined`, `@ac AC-01 @case AC-01.4 a different current task id stays inlined`, `@ac AC-01 @case AC-01.5 a different current execution revision stays inlined`, `@ac AC-01 @case AC-01.6 an empty or unmatched compacted text stays inlined`, and `@ac AC-01 @case AC-01.7 a slice checkpoint does not cite accepted records` keep those titles and their current assertions.
- The test titled `@ac AC-01 @case AC-01.1 an accepted slice is cited by checkpoint id and packet hash` keeps that title. Its expected citation lines gain the criterion id. The test titled `@ac AC-01 @case AC-01.8 a follow-up retrieval stays after the citation` keeps that title and still asserts the follow-up suffix after the citation.
- The tests titled `@ac AC-02 @case AC-02.1 a citation prompt fits the packing ceiling`, `@ac AC-02 @case AC-02.2 a pasted slice body still exceeds the packing ceiling`, and `@ac AC-03 @case AC-03.1 the citation change keeps the file and the ceilings` keep those titles. `PROMPT_MAX_BYTES` stays 81920 and `PACKET_MAX_BYTES` stays 65536.
- `review/final-packet-sources.ts` and `review/defaults/protocol/qa.md` stay at most 500 lines and at most 20480 bytes.
- The test `hard-crash QA reservations are conservatively charged once and a fresh slot may run` keeps `maxPromptTokens` 6100 and expected `inputTokens` 6223. If the GAP bullet makes that prompt exceed the 6100-token ceiling, shorten the bullet by replacing words already in it until that test passes. Do not change those two numbers.
- The tests titled `@ac AC-04 @case AC-04.1 slice QA review is limited to the slice obligations` and `@ac AC-04 @case AC-04.2 final QA review keeps the whole goal` stay unchanged in `review/qa-slice-scope.spec.mjs`.
- This host profile declares no `productEvidence`, so this goal has no obligations file.

## Public contract impact

`qaCriticTestOutput` for a final checkpoint names each cited slice's criterion ids on the `Accepted slice evidence` line, and it drops a reused record that yields no criterion id even when the caller passes that array directly. `matchingSlicePackets` no longer returns a record that yields no criterion id, so that record's sources stay in the final packet. The QA rubric GAP bullet exempts only a criterion id listed on such a line from the zero-citing GAP. `slicePackets` entries, the prompt ceilings, and the packet ceilings stay as they are.

## Acceptance criteria

1. AC-01: A cited slice line names that packet's criterion ids, and a packet with none stays inlined. Given an accepted current slice packet whose compacted text hashes to packetHash and whose source paths include review/page.tsx. Then matchingSlicePackets keeps a packet only when that text yields one or more criterion ids, qaCriticTestOutput writes those ids on the citation line and itself drops a directly passed reused record that yields no ids, and a packet with no criterion id stays in sources with no Accepted slice evidence line. Cases: AC-01.1: the test titled `@ac AC-01 @case AC-01.1 an accepted slice is cited by checkpoint id and packet hash` keeps that title, each citation line ends with AC-01, sources omit review/page.tsx, and the critic string contains neither `export const page = 1` nor either record's compactedText; AC-01.9: one reused record whose checkpointEvidence criterionId values are AC-08, then AC-02, then AC-02 makes qaCriticTestOutput emit slice-one, a space, the sha256 of that compacted text, a space, and AC-02 AC-08; AC-01.10: an accepted packet whose packetHash is the sha256 of `{"checkpointEvidence":[{"criterionId":"done"}]}` and whose source paths include review/page.tsx stays inlined with that page text in sources and with no Accepted slice evidence line; AC-01.11: qaCriticTestOutput for checkpoint kind final is called separately, without matchingSlicePackets, with reused compacted texts `not-json`, `{}`, `{"checkpointEvidence":null}`, `{"checkpointEvidence":"page"}`, `{"checkpointEvidence":1}`, and `{"checkpointEvidence":true}`, and each returned string equals the passed final text and contains no Accepted slice evidence line; AC-01.12: the same direct call with reused compacted texts `{"checkpointEvidence":[null]}`, `{"checkpointEvidence":["page"]}`, `{"checkpointEvidence":[[]]}`, `{"checkpointEvidence":[{"criterionId":1}]}`, and `{"checkpointEvidence":[{"criterionId":"done"}]}` returns the passed final text each time and contains no Accepted slice evidence line; AC-01.13: one direct reused array holds slice-one whose checkpointEvidence criterionId is AC-01 and slice-two whose compacted text is `not-json`, and qaCriticTestOutput cites only slice-one with AC-01 and does not cite slice-two; AC-01.14: for each compacted text `not-json`, `{}`, `{"checkpointEvidence":null}`, `{"checkpointEvidence":"page"}`, `{"checkpointEvidence":1}`, and `{"checkpointEvidence":true}`, an accepted packet whose packetHash is the sha256 of that text and whose source paths include review/page.tsx stays inlined through matchingSlicePackets with that page text in sources and with no Accepted slice evidence line; AC-01.15: for each compacted text `{"checkpointEvidence":[null]}`, `{"checkpointEvidence":["page"]}`, `{"checkpointEvidence":[[]]}`, `{"checkpointEvidence":[{"criterionId":1}]}`, and `{"checkpointEvidence":[{"criterionId":"done"}]}`, that same accepted matchingSlicePackets path stays inlined with that page text in sources and with no Accepted slice evidence line.
2. AC-02: A citation that names a criterion still fits the prompt ceiling, and pasting the stored body does not. Given buildPhasePrompt for phase qa, rubric Review., an empty touchedFiles list, and testOutput taken from qaCriticTestOutput. Then the citation prompt is at most PROMPT_MAX_BYTES, names the criterion id, and does not contain the stored body, and appending that body throws INPUT_OVERSIZED. Cases: AC-02.1: the test titled `@ac AC-02 @case AC-02.1 a citation prompt fits the packing ceiling` keeps that title, its compacted text is JSON whose checkpointEvidence criterionId is AC-01 and which contains PROMPT_MAX_BYTES bytes of the letter x, the prompt includes that packet hash and AC-01, the prompt does not include that run of x, and its UTF-8 byte length is at most PROMPT_MAX_BYTES; AC-02.2: the test titled `@ac AC-02 @case AC-02.2 a pasted slice body still exceeds the packing ceiling` keeps that title, and buildPhasePrompt on the AC-02.1 citation, a newline, and that same compacted text throws code INPUT_OVERSIZED and the message contains max 81920 bytes and contains 0 files and 0 tests.
3. AC-03: The GAP bullet exempts only a listed criterion id, and the file and the ceilings stay. Given loadRubric for phase qa from this repository and the source of review/final-packet-sources.ts. Then the loaded rubric contains the GAP bullet from Invariants, that bullet matches no AC-digit id, the three phrases named in Invariants remain, and the source file is at most 500 lines and at most 20480 bytes with PROMPT_MAX_BYTES 81920 and PACKET_MAX_BYTES 65536. Cases: AC-03.1: the test titled `@ac AC-03 @case AC-03.1 the citation change keeps the file and the ceilings` keeps that title, and the line count is at most 500, the byte length is at most 20480, PACKET_MAX_BYTES is 65536, and PROMPT_MAX_BYTES is 81920; AC-03.2: the line in review/defaults/protocol/qa.md that starts with `- **GAP:**` equals the GAP bullet from Invariants, loadRubric for phase qa includes that bullet and the three phrases named in Invariants, and that GAP line matches no `/AC-\d{2,}/`.

## Failure defenses

- Checkpoint kind `slice` never emits an `Accepted slice evidence:` line, so a slice review still applies the zero-citing GAP.
- A final checkpoint with no remaining covered records never emits an `Accepted slice evidence:` line.
- A hashed packet whose only `criterionId` is `done` stays in `sources` and off the citation.
- The same accepted matching path also leaves `review/page.tsx` in `sources` and emits no citation for `not-json`, `{}`, a null, string, number, or boolean `checkpointEvidence`, a null, string, or array entry, and a numeric `criterionId`.
- A direct `qaCriticTestOutput` call, with no `matchingSlicePackets` call, emits no `Accepted slice evidence:` line for unparsable text, a missing `checkpointEvidence`, a null, string, number, or boolean `checkpointEvidence`, a null, string, or array entry, a numeric `criterionId`, or the string `done`.
- A direct `reused` array that mixes one record with a criterion id and one record with none cites only the record with the id.
- A criterion id listed on a citation line is not a zero-citing GAP. An assigned criterion on no citation line still is.
- A packed assertion that does not address the Then is still a GAP, and one that contradicts the Then is still DIVERGENT.
- The AC-01.1 critic string does not contain `export const page = 1` or either record's `compactedText`.
- The AC-02.1 prompt does not contain its run of the letter x and stays at most `PROMPT_MAX_BYTES`.
- The existing AC-01.2 through AC-01.7 assertions stay in place, and the AC-04.1 and AC-04.2 slice-scope tests stay unchanged.
- No line of the GAP bullet matches `/AC-\d{2,}/`.
- `slicePackets` entries do not gain a criterion id field.

## Verification plan

- Update the shared citation expectation used by `@ac AC-01 @case AC-01.1` and `@ac AC-01 @case AC-01.8` so each line is checkpoint id, a space, packet hash, a space, and `AC-01`.
- Add `@ac AC-01 @case AC-01.9`, `@ac AC-01 @case AC-01.10`, `@ac AC-01 @case AC-01.11`, `@ac AC-01 @case AC-01.12`, `@ac AC-01 @case AC-01.13`, `@ac AC-01 @case AC-01.14`, and `@ac AC-01 @case AC-01.15` to `review/final-packet-sources.spec.mjs`. Each new title is a new `test` and asserts that case. AC-01.11, AC-01.12, and AC-01.13 call `qaCriticTestOutput` with an explicit `reused` array and do not call `matchingSlicePackets`. AC-01.14 and AC-01.15 save each listed compacted text with a matching `packetHash`, accept the closure, and assert `matchingSlicePackets` leaves `review/page.tsx` in `sources` and emits no citation.
- Change the AC-02.1 fixture so its `compactedText` is JSON with criterion id `AC-01` and a pad of `PROMPT_MAX_BYTES` bytes of `x`. Keep the AC-02.2 title and its overflow assertions.
- Add `@ac AC-03 @case AC-03.2` in that same spec file. It reads `review/defaults/protocol/qa.md` and calls `loadRubric` from `review/critic-prompt.ts`.
- Keep the existing AC-01.2 through AC-01.7 and AC-03.1 tests.
- Run `pnpm run test:unit` from this repository. That run includes the hard-crash reservation test with `maxPromptTokens` 6100 and `inputTokens` 6223.

## Unresolved questions

_None_

## Assumptions

- `qaCriticTestOutput` already receives each reused record's `compactedText`, so the criterion ids are read from that string and not from a new store query.
- `loadRubric` for phase `qa` includes `review/defaults/protocol/qa.md`. This draft proves the citation text and the rubric text in unit tests and does not call a model.
