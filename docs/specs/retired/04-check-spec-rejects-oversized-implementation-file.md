# Intent

Status: retired 2026-12-13 (implemented on `df1efb5`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

The default specifier skill tells an author what to do with a large implementation file. `check-spec` measures each existing non-test file named in Touched surfaces. A file longer than 24576 bytes is listed on `oversizedImplementationFiles` and blocks readiness, unless that same acceptance-criterion line contains that path as a whole path token and says `at most 24576 bytes`. A longer token such as `pkg/page.tsx.backup` does not name `pkg/page.tsx`. A file of 24576 bytes or fewer does not appear. A test file does not appear. `StrengthSessionsPage.tsx` at 22118 bytes would not be listed.

## Non-goals

- Do not change `packQualityEvidencePacket`. That behavior is `docs/specs/retired/03-quality-packet-reserves-implementation-file.md`.
- Do not make `check-spec` fail a file for the 20480-byte navigability ceiling.
- Do not walk a touched directory, follow a symlink, or measure a missing path.
- Do not edit the fitness-app copy of the specifier skill.
- Do not change the navigability gate or its recorded exceptions.
- Do not require Assumptions to repeat a file size. The skill tells the author to record it. `check-spec` does not parse Assumptions.

## Owning context

`cli` and `host` in `@evelbulgroz/agent-sdlc`.

## Touched surfaces

- cli/commands/maintenance.ts
- cli/commands/check-spec.spec.mjs
- host/skill-templates/specification-workflow/SKILL.md
- host/skill-templates/specification-workflow/SKILL.spec.mjs

## Invariants and constraints

- `checkSpecRun` still returns `ready` false when completeness, acceptance-criteria grammar, task readiness, spec-prompt packing, or occupied cases already fail. The size scan does not hide those failures.
- A touched surface is measured only when it is a relative path with no empty, `.`, or `..` segment, `lstat` says it is a regular file, and `isTestFilePath` rejects it. Directories, symlinks, missing paths, and other bullets are skipped.
- Byte length is the file's size in bytes. 24576 is allowed. 24577 is oversized.
- `oversizedImplementationFiles` is always present. Entries sort by path. Each entry is `path`, `bytes`, and `excused`.
- `excused` is true only when one acceptance-criterion line contains the phrase `at most 24576 bytes` and contains that relative path as a whole path token. A token is bounded on the left by the start of the line or a character outside `[A-Za-z0-9._/-]`, and on the right by the end of the line or a character outside that set. The character `.` is inside the set, so `pkg/page.tsx.backup` does not contain the token `pkg/page.tsx`. A substring search is not a match. A path on one line and the phrase on another line stays `excused` false.
- `ready` is false when any entry has `excused` false. An excused oversized file does not by itself make `ready` false.
- The result stays `ok` true. A blocking file uses process exit 2, the same exit `check-spec` uses when `ready` is false for an incomplete draft.
- The skill file gains three sentences, in this order: a non-test implementation path longer than 24576 bytes cannot be reserved whole, and the first slice splits it until that path is at most 24576 bytes before the behavior change; a non-test implementation path longer than 20480 bytes and at most 24576 bytes is recorded with its byte length in Assumptions, and that spec does not split the file; `check-spec` does not measure a test file, and a test file is a path `isTestFilePath` accepts.
- Before this change, `cli/commands/maintenance.ts` is 175 lines and 5991 bytes, `cli/commands/check-spec.spec.mjs` is 208 lines and 8079 bytes, and the skill file is 228 lines and 8054 bytes. `SKILL.spec.mjs` is new. Each authored file stays at or under 500 lines and 20480 bytes.
- `policy/contracts/quality-primitives.ts` keeps `maxPacketBytes: z.literal(24_576)`.

## Public contract impact

`check-spec` JSON gains `oversizedImplementationFiles`. Existing fields keep their meaning. No new command flag.

## Acceptance criteria

1. AC-01: `check-spec` lists only an existing non-test file longer than 24576 bytes. Given a complete goal whose Touched surfaces name the fixture path. Then `oversizedImplementationFiles` matches that scan and a blocking entry makes `ready` false with exit 2. Cases: AC-01.1: Given `pkg/page.tsx` is 24577 bytes. Then the only entry is that path with `bytes` 24577 and `excused` false, and `ready` is false; AC-01.2: Given `pkg/page.tsx` is 24576 bytes. Then `oversizedImplementationFiles` is empty and `ready` is true; AC-01.3: Given `pkg/page.spec.ts` is 24577 bytes. Then `oversizedImplementationFiles` is empty and `ready` is true; AC-01.4: Given the surfaces are the directory `pkg` and the missing path `pkg/absent.tsx`. Then `oversizedImplementationFiles` is empty and `ready` is true; AC-01.5: Given `pkg/page.tsx` is 20481 bytes. Then `oversizedImplementationFiles` is empty and `ready` is true.
2. AC-02: The split criterion excuses a file that is still over the cap. Given `pkg/page.tsx` is 24577 bytes. Then `excused` follows whether one criterion line contains both the path token and `at most 24576 bytes`. Cases: AC-02.1: Given that path and that phrase are on the same criterion line. Then the entry has `excused` true and `ready` is true; AC-02.2: Given the path is only on one criterion line and the phrase is only on another. Then the entry has `excused` false and `ready` is false; AC-02.3: Given the only line that contains `at most 24576 bytes` names `pkg/page.tsx.backup` and does not contain `pkg/page.tsx` bounded as its own path token. Then the entry has `excused` false and `ready` is false.
3. AC-03: The default specifier skill states the packet split, the navigability note, and the test-file exclusion. Given `host/skill-templates/specification-workflow/SKILL.md` after the change. Then it contains the three sentences named in Invariants, in that order.
4. AC-04: The check-spec files stay inside the navigability budget and the packet cap literal stays. Given `cli/commands/maintenance.ts`, `cli/commands/check-spec.spec.mjs`, and `policy/contracts/quality-primitives.ts` after the change. Then each of those two authored files is at most 500 lines and at most 20480 bytes, and `maxPacketBytes: z.literal(24_576)` is still present.

## Failure defenses

- An incomplete draft still reports its missing field. The size array does not replace that failure.
- A symlink touched surface is not measured.
- A path with an empty, `.`, or `..` segment is not measured.
- An excused file does not make `ready` true when grammar, task readiness, or spec-prompt packing already failed.
- A criterion line that names `pkg/page.tsx.backup` does not excuse the measured file `pkg/page.tsx`.
- `packQualityEvidencePacket` is not on an authored path.

## Verification plan

- `cli/commands/check-spec.spec.mjs` cites `@ac AC-01` with `@case AC-01.1`, `@case AC-01.2`, `@case AC-01.3`, `@case AC-01.4`, and `@case AC-01.5` in separate tests, `@ac AC-02` with `@case AC-02.1`, `@case AC-02.2`, and `@case AC-02.3` in separate tests, and `@ac AC-04`. Each citation has an assert.
- AC-02.3 uses a criterion line that names `pkg/page.tsx.backup` and contains `at most 24576 bytes`, and does not contain the token `pkg/page.tsx`. The measured file stays `pkg/page.tsx` at 24577 bytes. The test asserts `excused` false and `ready` false.
- `host/skill-templates/specification-workflow/SKILL.spec.mjs` cites `@ac AC-03`, reads the skill file, asserts the three sentences in order, and asserts that `SKILL.md` and `SKILL.spec.mjs` are each at most 500 lines and at most 20480 bytes.
- AC-04 reads the two check-spec files and `policy/contracts/quality-primitives.ts`.
- The tests `@ac AC-01 check-spec reports a ready host-led file` and `@ac AC-02 check-spec reports missing fields without creating a run` keep their assertions. The ready result includes `oversizedImplementationFiles` equal to an empty array.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `isTestFilePath` in `policy/contracts/primitives.ts` stays the test-file predicate.
- No ADR is offered. The 24576-byte check is local to `check-spec` and the skill text, and it can be reversed by removing that scan.
