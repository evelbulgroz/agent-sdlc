# Intent

Status: retired 2026-12-14 (implemented on `42e7b7f`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

A final quality packet reuses each accepted slice packet instead of inlining that slice's source again. `byteCount` is the UTF-8 length of the compacted final packet `promptPacketText` produces, and that length stays at most `PACKET_MAX_BYTES`. The final critic receives that compacted packet followed by each covered slice packet's stored compacted text. When reserved implementation files leave fewer serialized bytes than the shortest obligated assertions, the reason names those files, their raw sizes, and the bytes remaining. The quality card for that reason offers `stop` and does not offer `approve-correction`.

## Non-goals

- Do not change `PACKET_MAX_BYTES`, `PACKET_MAX_LINES`, `CANDIDATE_MAX_BYTES`, `CANDIDATE_MAX_LINES`, `PROMPT_MAX_BYTES`, `PROMPT_MAX_LINES`, `CRITIC_MAX_PROMPT_TOKENS`, `PLAN_DOCUMENT_MAX_BYTES`, `SPECIFIER_MAX_PROMPT_TOKENS`, or `REVIEWER_MAX_PROMPT_TOKENS`.
- Do not change `IMPLEMENTATION_FILE_CEILING`, `NAVIGABILITY_LINE_CEILING`, or `NAVIGABILITY_BYTE_CEILING`.
- Do not resume or repair run `2026-12-14-pwa-training-modality-dose-chart` or run `2026-12-14-pwa-training-modality-dose-chart-2`.
- Do not edit a fitness-app product file.
- Do not delete or shorten an obligated assertion to make a packet fit.
- Do not inline a covered source to fill spare packet bytes.
- Do not offer `approve-correction` when the packet reason starts with `Reserved files leave `.
- Do not change `qaReviewScope` slice or final prose.
- Do not edit `persistence/runtime-store.ts`.
- Do not add a field to `ClosureRecordSchema`.
- Do not shorten or omit the accepted-slice trailer to satisfy `PACKET_MAX_BYTES`.

## Owning context

`@evelbulgroz/agent-sdlc`

## Touched surfaces

- review/quality-evidence-packing.ts
- review/quality-evidence-packing.spec.mjs
- review/qa-slice-scope.ts
- review/quality-packet-compaction.spec.mjs
- review/final-packet-sources.ts
- review/final-packet-sources.spec.mjs
- review/qa-checkpoint.ts
- persistence/quality-records.ts
- policy/contracts/quality-records-schema.ts
- policy/contracts/quality-schema.spec.mjs
- workflow/quality-interrupt.ts
- workflow/nodes/quality-answer.ts
- workflow/quality-answer-recovery.spec.mjs

## Invariants and constraints

- A slice packet does not gain `slicePackets`, `integrationTreeSha`, or `selectedRevisions`. `ClosureRecordSchema` does not gain a field.
- A final packet always has those three fields. `slicePackets` is sorted by `checkpointId`. Each entry has `checkpointId`, `packetHash`, and `sourcePaths` sorted by path. `packetHash` is the sha256 of that slice's stored `compactedText`. `integrationTreeSha` is the final checkpoint tree. `selectedRevisions` is an array of `{ taskId, executionRevision, patchHash }` for the current revisions.
- A path is covered only when an accepted slice closure lists that path on its stored slice packet, the stored `compactedText` is a non-empty string, the sha256 of `compactedText` equals that record's `packetHash`, and every `selectedRevisions` entry on that closure has the same `taskId`, the same `executionRevision`, and the same `patchHash` as one current selected revision. `sources` omits a covered path. `implementationPaths` still includes it.
- A complete slice packet is stored before the slice critic runs. `quality.saveSlicePacket(runId, record)` stores `{ checkpointId, packetHash, sourcePaths, compactedText }` on the quality records object. `compactedText` is the string `promptPacketText` returns for that slice packet. `quality.listSlicePackets(runId)` returns one record per checkpoint id. Saving the same checkpoint id again replaces that record. `createQualityRecords` returns both methods, so `persistence/runtime-store.ts` stays unchanged.
- `qaCriticTestOutput` builds the critic `testOutput`. For checkpoint kind `final` and one or more covered records, it returns the compacted final packet, a newline, the line `Accepted slice evidence:`, a newline, and one block per covered record in `checkpointId` order. Each block is the checkpoint id, a space, the packet hash, a newline, and that record's `compactedText`. Further blocks are joined with a newline. A final checkpoint with no covered records returns the compacted final packet alone. Checkpoint kind `slice` returns the compacted slice packet alone, including when reused records are passed. `runCheckpointQaCritic` loads covered records with `quality.listSlicePackets` and passes `qaCriticTestOutput` as `testOutput` on both `executeReview` calls. The follow-up call appends a newline, `Follow-up retrieval: `, and `JSON.stringify` of the retrieval response. `promptPacketText` is not called on the combined string.
- `byteCount` stays the UTF-8 length of the compacted packet string. The accepted-slice trailer is outside `byteCount` and outside `sources`. The trailer copies the stored `compactedText` and does not read the covered worktree file again. The checkpoint does not shorten the trailer to satisfy `PACKET_MAX_BYTES`. `requireUntruncatedInput` stays true.
- `promptPacketText` still removes `observableOutcome`, `setupAction`, and `expectedResult` from checkpoint evidence, and on a final packet it still removes receipt attempt timing. Calling it twice returns the same string. `review/qa-slice-scope.ts` does not import the packer.
- `byteCount` is the UTF-8 length of that compacted JSON and not the accepted-slice trailer. A complete packet has `byteCount` at most `PACKET_MAX_BYTES` and `lineCount` at most `PACKET_MAX_LINES`.
- An implementation file that does not fit still uses `Implementation source exceeds the packet:`. A missing, escaped, or symlinked path still uses `Case source is unavailable:`.
- When at least one implementation file was reserved and the shortest obligated lines of the next case do not fit, the reason is `Reserved files leave N serialized bytes, short of the obligated assertions for CASE in PATH. Reserved files: FILE M bytes, FILE M bytes.` `N` is the compacted bytes still unused. Reserved files are sorted by path. The reason does not contain `Obligated assertions exceed the packet remainder`.
- When no implementation file was reserved and those obligated lines do not fit, the reason stays `Obligated assertions exceed the packet remainder: CASE in PATH`.
- The existing tests in `review/quality-evidence-packing.spec.mjs` that reserve an implementation file and expect the old remainder sentence are updated to the new sentence and keep their titles. The test that reserves no implementation file keeps the old sentence and its title.
- `QualityAnswerSchema` accepts action `stop` with a null correction. `stop` echoes the card's failure id, allows an empty evidence list, and is rejected when correction is an object.
- A `Reserved files leave ` interrupt has `allowedActions` exactly `["stop"]`. An `Implementation source exceeds the packet:` interrupt still has `allowedActions` exactly `["approve-correction"]`.
- A consumed `stop` answer creates no correction, leaves every task `targetTreeSha` unchanged, clears the pending interrupt, sets `blockedReason` to `QUALITY_PACKET_STOPPED`, and sets `lastError.metadata.qualityRecoveryAllowed` to false.
- Each non-test authored file stays at most 500 lines and at most 20480 bytes.

## Public contract impact

The quality answer action set gains `stop`. A final evidence packet gains `slicePackets`, `integrationTreeSha`, and `selectedRevisions`. The quality records object gains `saveSlicePacket` and `listSlicePackets`. The final critic `testOutput` for a final checkpoint is the compacted final packet plus an `Accepted slice evidence:` trailer that quotes each covered record's stored `compactedText`. Slice packets keep today's fields. Closure records keep today's fields. A remainder miss that reserved an implementation file uses the new `Reserved files leave ` reason. Callers that compared the old remainder sentence for that situation use the new sentence. The old sentence remains when no implementation file was reserved.

## Acceptance criteria

1. AC-01: A final packet omits source text covered by an accepted current slice packet, records that packet, and the final critic testOutput quotes the stored compacted slice text. Given a stored complete slice packet whose compacted text hashes to the recorded packet hash, whose closure is accepted for the current task id, execution revision, and patch hash, and whose source paths include review/page.tsx holding export const page = 1. Then sources omit review/page.tsx, implementationPaths still lists it, slicePackets includes that checkpoint id and packet hash, and qaCriticTestOutput for the final checkpoint contains Accepted slice evidence:, that checkpoint id, that packet hash, and export const page = 1. Cases: AC-01.1: Given the closure revision taskId slice-task, executionRevision 1, and patchHash equal the current selected revision, and the stored compacted text hashes to packetHash. Then sources has no review/page.tsx key, slicePackets includes that checkpoint id and packet hash, byteCount equals the UTF-8 length of the compacted final packet, and qaCriticTestOutput returns the compacted final packet, a newline, Accepted slice evidence:, a newline, that checkpoint id, a space, that packet hash, a newline, and the stored compacted text; AC-01.2: Given the stored packet exists and the slice closure is not accepted. Then sources include the full review/page.tsx text, slicePackets omits that checkpoint id, and qaCriticTestOutput returns the compacted final packet with no Accepted slice evidence: line; AC-01.3: Given the slice closure is accepted, taskId is slice-task, executionRevision is 1, and the current patchHash differs. Then sources include the full review/page.tsx text, slicePackets omits that checkpoint id, and qaCriticTestOutput returns the compacted final packet with no Accepted slice evidence: line; AC-01.4: Given the slice closure is accepted, executionRevision is 1, patchHash matches, and the current taskId is other-task. Then sources include the full review/page.tsx text, slicePackets omits that checkpoint id, and qaCriticTestOutput returns the compacted final packet with no Accepted slice evidence: line; AC-01.5: Given the slice closure is accepted, taskId is slice-task, patchHash matches, and the current executionRevision is 2. Then sources include the full review/page.tsx text, slicePackets omits that checkpoint id, and qaCriticTestOutput returns the compacted final packet with no Accepted slice evidence: line; AC-01.6: Given the slice closure is accepted for taskId slice-task, executionRevision 1, and the same patchHash, and the stored compacted text is empty or is the string {} while packetHash remains the hash of the real slice text. Then sources include the full review/page.tsx text, slicePackets omits that checkpoint id, and qaCriticTestOutput returns the compacted final packet with no Accepted slice evidence: line.
2. AC-02: The packet ceiling applies to the compacted prompt text. Given obligation prose that promptPacketText removes. Then a packet whose compacted JSON fits and whose uncompacted JSON exceeds PACKET_MAX_BYTES is complete, and byteCount equals the compacted UTF-8 length. Cases: AC-02.1: Given one implementation file of 32 bytes and one obligation whose observableOutcome is 70000 bytes of the letter a. Then status is complete, byteCount is at most PACKET_MAX_BYTES, and byteCount is less than the uncompacted JSON length.; AC-02.2: Given a packet string that promptPacketText has already compacted. Then a second promptPacketText call returns the same string.
3. AC-03: A remainder miss names the reserved files and the bytes left. Given a passing receipt and one reserved implementation file that fits under PACKET_MAX_BYTES. Then a case whose shortest obligated lines do not fit the compacted remainder is insufficient_evidence with empty text and empty files, and the reason names the file, its raw size, the bytes remaining, and the case id. Cases: AC-03.1: Given review/page.tsx is reserved and the failing case is AC-01.1 in review/page.spec.mjs. Then the reason is `Reserved files leave N serialized bytes, short of the obligated assertions for AC-01.1 in review/page.spec.mjs. Reserved files: review/page.tsx M bytes.` where M is the raw file length and N is the compacted bytes still unused, and the reason does not contain `Obligated assertions exceed the packet remainder`.; AC-03.2: Given no implementation file is reserved and the obligated title and assertion exceed PACKET_MAX_BYTES. Then the reason is `Obligated assertions exceed the packet remainder: AC-01.1 in review/page.spec.mjs`.
4. AC-04: Authored non-test files stay inside the navigability budget and the packet constant stays put. Given the non-test authored files and policy/review-input-budget.ts after the change. Then each non-test authored file is at most 500 lines and at most 20480 bytes, and PACKET_MAX_BYTES is 65536.
5. AC-05: The reserved-files remainder offers stop and does not start a correction. Given a quality interrupt whose packet reason starts with `Reserved files leave `. Then allowedActions is exactly stop, a stop answer leaves task trees unchanged, and an approve-correction answer is rejected. Cases: AC-05.1: Given QualityAnswerSchema and a stop answer that echoes the failure id, has an empty evidence list, and has a null correction. Then the schema accepts it, and the same answer with a correction object is rejected.; AC-05.2: Given that interrupt and a consumed stop answer. Then no correction record is created, every task targetTreeSha is unchanged, blockedReason is QUALITY_PACKET_STOPPED, qualityRecoveryAllowed is false, and the continuation action is stop with reason HALTED.; AC-05.3: Given an interrupt whose reason is `Implementation source exceeds the packet: review/page.tsx is 65537 bytes and 65536 bytes remain`. Then allowedActions is exactly approve-correction.

## Failure defenses

- A slice closure that is not accepted does not cover a path, even when a slice packet record exists.
- A matching accepted closure with a different current patch hash does not cover a path when the task id and execution revision still match.
- A matching accepted closure whose task id differs does not cover a path when the execution revision and patch hash still match.
- A matching accepted closure whose execution revision differs does not cover a path when the task id and patch hash still match.
- A stored record whose compacted text is empty, or whose sha256 differs from packetHash, does not cover a path.
- A final critic testOutput for a covered path contains that stored compacted text, including export const page = 1.
- A slice checkpoint testOutput has no Accepted slice evidence: line.
- A final packet with no stored slice packets inlines every source, includes slicePackets as an empty array, the integration tree, and the selected revisions, and its critic testOutput is the compacted final packet alone.
- Compacting a packet twice yields the same text and the same packet hash.
- An insufficient packet still has empty text and empty files, including the new remainder reason.
- `stop` with a correction object fails schema validation.
- `approve-correction` on a `Reserved files leave ` interrupt is `POLICY_VIOLATION`.
- A missing implementation path still produces `Case source is unavailable:` and does not use the reserved-files reason.
- `stop` does not call the correction runner and does not change a task patch hash.

## Verification plan

- `review/quality-packet-compaction.spec.mjs` cites `@ac AC-02` with `@case AC-02.1` and `@case AC-02.2` in separate tests, and `@ac AC-03` with `@case AC-03.1` and `@case AC-03.2` in separate tests. Each citation has an assert.
- AC-02.1 builds the 32-byte implementation file and the 70000-byte observableOutcome, asserts status complete, asserts byteCount is at most `PACKET_MAX_BYTES`, and asserts byteCount is less than the uncompacted JSON length.
- AC-03.1 computes N from the compacted packet that contains only the reserved file, asserts the exact reason sentence, and asserts the old remainder sentence is absent.
- AC-03.2 asserts the exact old remainder sentence.
- `review/final-packet-sources.spec.mjs` cites `@ac AC-01` with `@case AC-01.1`, `@case AC-01.2`, `@case AC-01.3`, `@case AC-01.4`, `@case AC-01.5`, and `@case AC-01.6` in separate tests, and `@ac AC-04`. Each citation has an assert.
- AC-01 saves the slice packet through `quality.saveSlicePacket`, reads it back with `quality.listSlicePackets`, packs the final packet, and asserts sources, implementationPaths, slicePackets, integrationTreeSha, and selectedRevisions. The listed `compactedText` is the text passed to `qaCriticTestOutput`.
- AC-01.1 asserts the returned critic string equals the compacted final packet, a newline, `Accepted slice evidence:`, a newline, the checkpoint id, a space, the packet hash, a newline, and the stored compacted text. It asserts `byteCount` equals the UTF-8 length of that compacted final packet and is smaller than the critic string. The same test asserts checkpoint kind `slice` returns the compacted text when reused records are passed, and asserts a follow-up value `{"outcome":"complete"}` is appended as a newline plus `Follow-up retrieval: {"outcome":"complete"}`.
- AC-01.3, AC-01.4, and AC-01.5 each change one revision field while the other two stay equal, and each asserts the full review/page.tsx text is in sources and the critic string has no `Accepted slice evidence:` line.
- AC-01.6 asserts the empty `compactedText` and asserts `compactedText` of `{}` whose sha256 is not the recorded packet hash. Both leave the full review/page.tsx text in sources.
- The same file asserts `review/qa-checkpoint.ts` passes `qaCriticTestOutput` as `testOutput` on both `executeReview` calls, and that those calls take the covered records from `quality.listSlicePackets`. That assert reads the checkpoint source and does not call the critic.
- AC-04 reads the non-test authored files and `policy/review-input-budget.ts` and asserts the line count, the byte length, and `PACKET_MAX_BYTES` equal to 65536.
- `policy/contracts/quality-schema.spec.mjs` cites `@ac AC-05` with `@case AC-05.1` and asserts the schema accept and reject.
- `workflow/quality-answer-recovery.spec.mjs` cites `@ac AC-05` with `@case AC-05.2` and `@case AC-05.3` in separate tests and asserts allowedActions, the unchanged targetTreeSha values, `QUALITY_PACKET_STOPPED`, `qualityRecoveryAllowed` false, and the continuation stop and HALTED.
- The existing remainder tests in `review/quality-evidence-packing.spec.mjs` keep their titles. The reserved-file test expects the new sentence. The test with no reserved implementation file expects the old sentence.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit`.

## Unresolved questions

_None_

## Assumptions

- No ADR is offered. The final packet omits a covered source and records the slice packet hash. The final critic testOutput appends the stored compacted text that hashes to that packet hash. Restoring today's critic input means inlining those sources and appending no trailer.
- The slice packet hash is the sha256 of the stored compacted text, which is the string `promptPacketText` returns for the slice packet.
- This host declares no productEvidence, so this goal has no obligations file.
- The motivating final packet was about 79200 compacted bytes against `PACKET_MAX_BYTES` 65536 because six implementation files were reserved together. Slice reviews for that run had already passed. Omitting covered sources brings the final packet under that ceiling. The critic still receives the stored slice texts. An assembled prompt over `PROMPT_MAX_BYTES` keeps the existing untruncated-input failure. This goal does not raise either ceiling.
