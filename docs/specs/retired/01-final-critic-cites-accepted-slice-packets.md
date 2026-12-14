# Intent

Status: retired 2026-12-14 (implemented on `5e2230b`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

The final QA critic cites each accepted slice packet by checkpoint id and packet hash. It does not receive that packet's stored compacted text. `qaCriticTestOutput` for checkpoint kind `final` returns the compacted final packet, a newline, the line `Accepted slice evidence:`, a newline, and one line per covered record in `checkpointId` order. Each line is the checkpoint id, a space, and the packet hash. A prompt built from that citation fits `PROMPT_MAX_BYTES`. The same prompt with the stored compacted text appended still throws `INPUT_OVERSIZED`.

## Non-goals

- Do not change `PACKET_MAX_BYTES`, `PACKET_MAX_LINES`, `CANDIDATE_MAX_BYTES`, `CANDIDATE_MAX_LINES`, `PROMPT_MAX_BYTES`, `PROMPT_MAX_LINES`, or `CRITIC_MAX_PROMPT_TOKENS`.
- Do not change `requireUntruncatedInput`.
- Do not paste `compactedText` when the citation would still fit under `PROMPT_MAX_BYTES`.
- Do not inline a covered source back into `sources`.
- Do not add a critic tool or follow-up retrieval that reads the stored compacted text.
- Do not change `matchingSlicePackets`, `saveSlicePacket`, `listSlicePackets`, or `ClosureRecordSchema`.
- Do not edit `review/qa-checkpoint.ts`, `review/critic-prompt.ts`, `review/quality-evidence-packing.ts`, `review/qa-slice-scope.ts`, or `persistence/quality-records.ts`.
- Do not resume run `2026-12-14-pwa-training-modality-dose-chart`, run `2026-12-14-pwa-training-modality-dose-chart-2`, or run `2026-12-14-pwa-training-modality-dose-chart-3`.
- Do not edit a fitness-app product file.

## Owning context

`@evelbulgroz/agent-sdlc`

## Touched surfaces

- review/final-packet-sources.ts
- review/final-packet-sources.spec.mjs

## Invariants and constraints

- A covered record is still the record `matchingSlicePackets` returns. Coverage rules stay as landed by `42e7b7f`.
- `sources` still omits a covered path. `implementationPaths` still includes it. `slicePackets` still lists `checkpointId`, `packetHash`, and sorted `sourcePaths`. `packetHash` is still the sha256 of the stored `compactedText`. `integrationTreeSha` and `selectedRevisions` stay on the final packet. A slice packet still has no `slicePackets` field.
- `byteCount` stays the UTF-8 length of the compacted final packet from `promptPacketText`. The citation trailer stays outside `byteCount`.
- Checkpoint kind `slice` still returns its compacted text alone, including when covered records are passed. A final checkpoint with no covered records still returns the compacted final packet alone and has no `Accepted slice evidence:` line.
- The follow-up call still appends a newline, `Follow-up retrieval: `, and `JSON.stringify` of the retrieval response. `promptPacketText` is not called on the combined string.
- `runCheckpointQaCritic` still loads covered records with `quality.listSlicePackets` and still passes `qaCriticTestOutput` as `testOutput` on both `executeReview` calls. Both calls keep `requireUntruncatedInput` true.
- `buildPhasePrompt` still throws `INPUT_OVERSIZED` when the assembled prompt exceeds `PROMPT_MAX_BYTES` or `PROMPT_MAX_LINES`. QA review does not truncate that prompt.
- The tests titled with `@case AC-01.2`, `@case AC-01.3`, `@case AC-01.4`, `@case AC-01.5`, and `@case AC-01.6` keep those titles and still assert the full `review/page.tsx` text is in `sources` and the critic string has no `Accepted slice evidence:` line. The new slice-checkpoint test uses `@case AC-01.7`. The new follow-up test uses `@case AC-01.8`.
- `review/final-packet-sources.ts` stays at most 500 lines and at most 20480 bytes.

## Public contract impact

The final critic `testOutput` for one or more covered records no longer appends each record's stored `compactedText`. It appends `Accepted slice evidence:` and one `checkpointId packetHash` line per covered record, sorted by `checkpointId`. Slice storage, final packet fields, coverage rules, packet ceilings, and prompt ceilings stay as landed by `42e7b7f`.

## Acceptance criteria

1. AC-01: The final critic testOutput cites each covered slice by checkpoint id and packet hash and omits the stored compacted text. Given a stored complete slice packet whose compacted text contains export const page = 1, whose sha256 equals packetHash, and whose closure is accepted for the current task id, execution revision, and patch hash. Then sources omit review/page.tsx, implementationPaths still lists it, slicePackets includes that checkpoint id and packet hash, and qaCriticTestOutput for checkpoint kind final returns the compacted final packet plus the citation lines and does not contain export const page = 1. Cases: AC-01.1: Given slice-one and slice-two are both saved, slice-one sorts before slice-two, and each record has its own accepted closure whose binding checkpoint id equals that record, whose checkpoint kind is slice, and whose selected revisions are task id slice-task, execution revision 1, and the same patch hash. Then the critic string equals the compacted final packet, a newline, Accepted slice evidence:, a newline, slice-one, a space, its packet hash, a newline, slice-two, a space, its packet hash, byteCount equals the UTF-8 length of that compacted final packet and is less than the critic string, and the critic string does not include export const page = 1 or either stored compacted text; AC-01.7: Given checkpoint kind slice and those covered records. Then qaCriticTestOutput returns that slice compacted text and the result has no Accepted slice evidence: line; AC-01.8: Given checkpoint kind final, those covered records, and followUpResponseJson {"outcome":"complete"}. Then the result is the AC-01.1 critic string, a newline, and Follow-up retrieval: {"outcome":"complete"}.
2. AC-02: A QA prompt that carries the citation fits the prompt ceiling, and the same prompt with the stored compacted text appended does not. Given buildPhasePrompt for phase qa, rubric Review., an empty touchedFiles list, and testOutput taken from qaCriticTestOutput. Then the citation prompt is at most PROMPT_MAX_BYTES, and the pasted body throws INPUT_OVERSIZED. Cases: AC-02.1: Given one covered record whose compacted text is PROMPT_MAX_BYTES bytes of the letter x, checkpoint id slice-one, and compacted final packet {"sources":{}}. Then buildPhasePrompt returns a string whose UTF-8 length is at most PROMPT_MAX_BYTES, the string includes Accepted slice evidence: and that packet hash, and the string does not include that run of the letter x; AC-02.2: Given testOutput is the AC-02.1 citation, a newline, and that same run of the letter x. Then buildPhasePrompt throws code INPUT_OVERSIZED and the message contains max 81920 bytes and contains 0 files and 0 tests.
3. AC-03: The citation edit stays inside the navigability budget and leaves both ceilings unchanged. Given review/final-packet-sources.ts and policy/review-input-budget.ts after the edit. Then the source file is at most 500 lines and at most 20480 bytes, PACKET_MAX_BYTES is 65536, and PROMPT_MAX_BYTES is 81920. Cases: AC-03.1: Given those two files. Then the line count is at most 500, the byte length is at most 20480, PACKET_MAX_BYTES is 65536, and PROMPT_MAX_BYTES is 81920.

## Failure defenses

- A final critic string for a covered record does not contain that record's stored compacted text.
- A final critic string for a covered record does not contain export const page = 1 when that marker exists only in the omitted source and the stored compacted text.
- Two covered records appear in checkpointId order on separate lines, with no compacted text between them.
- Checkpoint kind slice never emits an Accepted slice evidence: line.
- A final checkpoint with an empty covered-record list never emits an Accepted slice evidence: line.
- An unaccepted closure, a mismatched task id, a mismatched execution revision, a mismatched patch hash, an empty compacted text, and a compacted text whose sha256 differs from packetHash still inline review/page.tsx and emit no citation line.
- Appending the stored compacted text after a fitting citation still makes buildPhasePrompt throw INPUT_OVERSIZED.
- The follow-up retrieval suffix stays after the citation and does not replace it.

## Verification plan

- Replace the test titled `@ac AC-01 @case AC-01.1 an accepted current slice packet is quoted in the final critic input` with `@ac AC-01 @case AC-01.1 an accepted slice is cited by checkpoint id and packet hash`. Add `@ac AC-01 @case AC-01.7 a slice checkpoint does not cite accepted records` and `@ac AC-01 @case AC-01.8 a follow-up retrieval stays after the citation`.
- AC-01.1 keeps the page marker `export const page = 1` and saves both `slice-one` and `slice-two`. It accepts two closures. One closure binds checkpoint id `slice-one`. The other binds checkpoint id `slice-two`. Each closure has status `accepted`, checkpoint kind `slice`, and selected revisions for task id `slice-task`, execution revision 1, and the same patch hash. The current revisions match those selected revisions. The test then asserts sources, implementationPaths, slicePackets, integrationTreeSha, selectedRevisions, byteCount, and the exact critic string.
- AC-01.7 calls `qaCriticTestOutput` with checkpoint kind `slice` and the covered records and asserts the returned text equals the slice compacted text.
- AC-01.8 asserts the follow-up suffix on the AC-01.1 string.
- Add `@ac AC-02 @case AC-02.1 a citation prompt fits the packing ceiling` and `@ac AC-02 @case AC-02.2 a pasted slice body still exceeds the packing ceiling`. Both call `buildPhasePrompt` with phase `qa`, rubric `Review.`, specSummary `Result is visible.`, acceptanceCriteria empty, and touchedFiles empty.
- AC-02.1 builds the letter-x body from the imported `PROMPT_MAX_BYTES`, passes the citation as testOutput, and asserts the length, the hash, and the absent letter-x run.
- AC-02.2 passes that citation plus a newline plus the letter-x run and asserts `error.code` is `INPUT_OVERSIZED` and the message contains `max 81920 bytes` and `0 files and 0 tests`.
- Add `@ac AC-03 @case AC-03.1 the citation change keeps the file and the ceilings`. It reads `review/final-packet-sources.ts` and asserts the line count and byte length, and it asserts `PACKET_MAX_BYTES` is 65536 and `PROMPT_MAX_BYTES` is 81920.
- Keep the existing `@case AC-01.2` through `@case AC-01.6` titles, the `qa checkpoint passes covered slice packets into both critic calls` test, and the `@ac AC-04 authored non-test files stay inside the navigability budget` test.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- No ADR is offered. Raising `PROMPT_MAX_BYTES` was rejected. Pasting a slice body only when it fits was rejected. The final critic trusts the accepted slice by checkpoint id and packet hash.
- This host declares no productEvidence, so this goal has no obligations file.
- Run `2026-12-14-pwa-training-modality-dose-chart-3` blocked at revision 30 before the final critic call. The assembled prompt was 103092 bytes and 104 lines, with 0 files and 0 tests. The four stored compacted texts were 14459, 13266, 10418, and 39128 bytes. This goal does not repair that run.
- `review/final-packet-sources.ts` is 127 lines and 4872 bytes, so this goal does not split it.
- The citation replaces the trailer landed by `42e7b7f`. Slice QA remains the review that sees the stored compacted text.
