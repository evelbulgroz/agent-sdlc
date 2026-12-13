# Intent

Status: retired 2026-12-13 (implemented on `df1efb5`). This file is no longer a `check-spec` goal. The host profile declares no productEvidence, so this goal has no obligations file.

## Goal

`packQualityEvidencePacket` reserves each obligated implementation file, other than a case file, before it spends bytes on case excerpts. A file that fits in the unused source bytes is kept in full. Case excerpts then use only the bytes that remain on both counters. The source counter is the sum of the raw UTF-8 lengths of the packed files. The serialized counter is `byteCount`, the UTF-8 length of `JSON.stringify` of the packet. Both stop at 24576. JSON keys, checkpoint and receipt metadata, and escaping belong only to the serialized counter, so an excerpt that fills the unused source bytes can still make `byteCount` exceed 24576 and must shrink further. When the untrimmed excerpts fit both counters, they stay byte-for-byte what `excerptObligatedCases` returns today. When they do not, every obligated case first keeps its title line and its assertion lines, and extra whole lines are added only while the excerpts stay within both remainders. `packet.files` still lists case excerpts before implementation files. `maxPacketBytes` stays 24576.

## Non-goals

- Do not change `maxPacketBytes`, `maxPacketLines`, `maxTotalBytesPerCandidate`, or `maxTotalLinesPerCandidate`.
- Do not trim, hash-substitute, or omit an implementation file that fits in the unused source bytes.
- Do not skip an implementation file that does not fit in order to include a later smaller file.
- Do not change `retrieveQualitySource`, `makeQualityRetrievalRequest`, or `qa-checkpoint.ts`.
- Do not change the `Case source is unavailable` reason for a missing, escaped, or unreadable path.
- Do not change excerpting when the implementation path is the case file.
- Do not edit `apps/frontends/fitnessapp-pwa-frontend`.

## Owning context

`review` in `@evelbulgroz/agent-sdlc`.

## Touched surfaces

- review/quality-evidence-packing.ts
- review/quality-evidence-packing.spec.mjs
- review/obligation-case-excerpt.ts

## Invariants and constraints

- `packQualityEvidencePacket` still returns `complete` or `insufficient_evidence`. An insufficient packet has empty `text` and empty `files`.
- Implementation paths that are not case files are read in sorted path order. Each full file is reserved while its raw UTF-8 length fits in the unused source bytes. Unused source bytes start at 24576 and fall by each reserved file's raw UTF-8 length. The first file that does not fit stops the packet. AC-02 reports that source remainder.
- Case paths stay sorted, and `packet.files` lists every case excerpt before every implementation file. `sources` keeps that insertion order.
- `byteCount` is `Buffer.byteLength(JSON.stringify(packet), 'utf8')` and stays that value. A complete packet has `byteCount` at most 24576 and a source sum at most 24576. The escaped length of a source string is `Buffer.byteLength(JSON.stringify(content), 'utf8') - 2`. The envelope is the serialized length of the same packet with every source string empty. `JSON.stringify` does not shorten a source string. Keys, metadata, and escaping are inside the envelope or the escaped length, not inside the source counter. The AC-01.1 and AC-04.2 fixtures use one obligation and one receipt whose measured empty-source envelope is below 2311, so a 22265-byte unescaped implementation file leaves a positive serialized remainder below 2311.
- Before any case receives a line that is neither its title nor an assertion, every obligated case in that file receives its title line and its assertion lines. Extra lines are whole lines. They are added only while the excerpts stay inside the unused source bytes and the unused serialized bytes. The second case's title line and assertion line are packed before the first case receives a setup line.
- Title and assertion lines that fit the unused source bytes but not the unused serialized bytes use the obligated-assertions reason. They do not use `Case source is unavailable` or the generic obligations-and-sources reason.
- When the joined untrimmed excerpts fit on both counters, that file's packed content equals the `excerptObligatedCases` text.
- `lineCount` stays the sum of the packed file line counts plus the one-line JSON text.
- The test `checkpoint packet includes obligated test excerpts and the implementation source once` keeps its assertions, including the exact implementation text `export const budget = 1;\n` and the absence of `unrelated sentinel`.
- The test `checkpoint packet excerpts a cited test from a file larger than the packet ceiling` keeps its assertions.
- The test `checkpoint packet names a cited case that has no excerpt` keeps the reason `Obligated case AC-01.1 has no excerpt in review/critic-budget.spec.mjs`.
- `fitCallback` in `review/obligation-case-excerpt.ts` remains the assertion-first trimmer. Export it for the packer.
- Before this change, `review/quality-evidence-packing.ts` is 224 lines and 7891 bytes, `review/quality-evidence-packing.spec.mjs` is 209 lines and 8091 bytes, and `review/obligation-case-excerpt.ts` is 107 lines and 4583 bytes. Each authored file stays at or under 500 lines and 20480 bytes.
- `policy/contracts/quality-primitives.ts` keeps `maxPacketBytes: z.literal(24_576)`.

## Public contract impact

None for the packet fields. `status`, `reason`, `text`, `files`, `byteCount`, and `lineCount` stay. `byteCount` remains the UTF-8 length of the serialized packet and is still at most 24576 on a complete packet. A file that exists and does not fit uses a new `reason` string. Callers still read `reason` as a string.

## Acceptance criteria

1. AC-01: A full implementation file is reserved before case bodies, and the bodies shrink to the leftover bytes. Given `maxPacketBytes` 24576. Then the packet status is `complete`, `byteCount` is at most 24576, the implementation content equals the file, and every obligated case keeps its title and an assertion. Cases: AC-01.1: Given one implementation file of 22265 bytes of the letter a, with no quote, backslash, or control character, and one case file whose untrimmed obligated bodies are 4388 bytes across two cases. The first case title cites AC-07.1, its assertion line is expect(1).toBe(1), and one setup line contains setup-padding. The second case title cites AC-07.2 and its assertion line is expect(2).toBe(2). Then the implementation content is the full 22265 bytes, the case excerpt raw length is strictly less than 2311, the excerpt contains both titles and both assertion lines, and the excerpt does not contain setup-padding; AC-01.2: Given an implementation file of 20 bytes and one case whose untrimmed body contains an assertion and a setup line and fits beside that file on both counters. Then the packed case content contains the setup line.
2. AC-02: An implementation file that does not fit names its size and the bytes still unused. Given a passing receipt and `maxPacketBytes` 24576. Then the status is `insufficient_evidence`, `text` is empty, `files` is empty, and the reason does not contain `unavailable`. Cases: AC-02.1: Given `review/page.tsx` is 24577 bytes and it is the only implementation file. Then the reason is `Implementation source exceeds the packet: review/page.tsx is 24577 bytes and 24576 bytes remain`; AC-02.2: Given sorted paths `review/a.ts` of 20000 bytes, `review/b.ts` of 10000 bytes, and `review/z.ts` of 1000 bytes. Then the reason is `Implementation source exceeds the packet: review/b.ts is 10000 bytes and 4576 bytes remain`.
3. AC-03: A missing implementation file stays unavailable. Given the implementation path `review/missing.ts` is absent and the case file has its obligated excerpt. Then the status is `insufficient_evidence` and the reason is `Case source is unavailable: review/missing.ts`.
4. AC-04: Title and assertion lines that exceed the remainder fail without calling the file unavailable. Given a passing receipt and `maxPacketBytes` 24576. Then the status is `insufficient_evidence`, `files` is empty, and the reason does not contain `unavailable`. Cases: AC-04.1: Given an implementation file of 24500 bytes and one obligated case whose title line plus assertion line is longer than the 76 source bytes that remain. Then the reason is `Obligated assertions exceed the packet remainder: AC-01.1 in review/page.spec.mjs`; AC-04.2: Given an implementation file of 22265 bytes of the letter a and one obligated case whose title line plus assertion line fit in the 2311 source bytes that remain, while the serialized length of that file plus those lines plus the empty-source envelope is above 24576. Then the reason is `Obligated assertions exceed the packet remainder: AC-01.1 in review/page.spec.mjs`.
5. AC-05: The packer and the excerpt helper stay inside the navigability budget. Given the three authored files and `policy/contracts/quality-primitives.ts` after the change. Then each authored file is at most 500 lines and at most 20480 bytes, and `maxPacketBytes: z.literal(24_576)` is still present.

## Failure defenses

- A missing, escaped, or symlinked implementation path still produces `Case source is unavailable` and does not use the exceeds-packet reason.
- An implementation path that is the case file stays on the excerpt path. A suite larger than 24576 bytes still contributes only its obligated callback.
- A case with no excerpt still reports `Obligated case AC-01.1 has no excerpt in review/critic-budget.spec.mjs`.
- No obligated case is left without a title and an assertion while another case receives extra lines. In the AC-01.1 fixture, `expect(2).toBe(2)` is present and `setup-padding` is absent.
- An excerpt that fills the unused source bytes is still trimmed when that excerpt would make `byteCount` exceed 24576. The raw sum 22265 plus 2311 is not a complete packet.
- An insufficient packet does not include a partial implementation file.
- `retrieveQualitySource` is not called while the initial packet is built.

## Verification plan

- `review/quality-evidence-packing.spec.mjs` cites `@ac AC-01` with `@case AC-01.1` and `@case AC-01.2` in separate tests, `@ac AC-02` with `@case AC-02.1` and `@case AC-02.2` in separate tests, `@ac AC-03`, `@ac AC-04` with `@case AC-04.1` and `@case AC-04.2` in separate tests, and `@ac AC-05`. Each citation has an assert.
- AC-01.1 builds the 22265-byte file of the letter a and the 4388-byte two-case fixture. The first case has a title citing AC-07.1, the assertion line `expect(1).toBe(1)`, and one setup line containing `setup-padding`. The second case has a title citing AC-07.2 and the assertion line `expect(2).toBe(2)`. The test asserts status complete, `byteCount` at most 24576, the full implementation bytes, an excerpt raw length strictly under 2311, both titles, both assertion lines, and the absence of `setup-padding`.
- AC-04.2 measures the empty-source envelope, asserts that envelope is below 2311, and sizes the assertion line so its escaped length is at most 2311 and the envelope plus 22265 plus that escaped length is above 24576.
- AC-05 reads the three authored files and `policy/contracts/quality-primitives.ts` and asserts the line count, the byte length, and the `z.literal(24_576)` text.
- The three named existing tests keep their titles and assertions.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `excerptObligatedCases` remains the untrimmed callback extractor.
- `fitCallback` remains the function that keeps the case title and the assertion lines first.
- No ADR is offered. Reserving the implementation file is local to `packQualityEvidencePacket` and can be reversed by spending bytes on excerpts first.
- This goal does not raise `maxPacketBytes` to absorb the JSON envelope. `byteCount` remains the serialized length.
