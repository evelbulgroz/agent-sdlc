# Intent

Status: retired 2026-12-13 (implemented on `0b32c22`). This file is no longer a `check-spec` goal.

## Goal

When a post-hoc verification command produces more than 32000 bytes, the next implementer prompt still shows the raw tail of that output. The prompt keeps the first 40 lines and the last 120 lines of each non-empty stream, names the omitted line range in the page file, and asks the model to read the omitted page before editing. The page file stays the full raw stdout followed by the full raw stderr, with no character inserted between them. Its line count is the newline split of that concatenation: a stdout chunk with no trailing newline shares its last line with stderr, and a trailing newline counts as an empty last line. A log of 32000 bytes or fewer stays fully inlined. The harness does not interpret the log, and it still accepts an edit that never reads the page.

## Non-goals

- Do not search stdout or stderr for `error TS`, `FAIL `, `Failed Tests`, a framework name, or a test-file path.
- Do not change `presentPagedText`, `EXECUTOR_PAGE_EDGE_LINES`, `read_file` paging, `execution/tool-read.ts`, or `execution/tool-read.spec.mjs`.
- Do not raise `MINIMAL_MAX_ATTEMPTS` above 3, `MINIMAL_TOOL_CALL_CAP` above 150, or `MINIMAL_ATTEMPT_WALL_MS` above 60 minutes.
- Do not reject `write_file`, `replace_in_file`, `replace_snapshot_range`, or `delete_file` because the page was not read.
- Do not edit the implementer role JSON, `promptBlocks` block 0, or `execution/README.md`.
- Do not add a second run of a verification argv. That behavior belongs to `docs/specs/retired/02-verification-rerun-confirms-a-flake.md`.
- Do not change `repairFeedback` or the evidence-summary precedence in `execution/evidence-failure-message.ts`.

## Owning context

`execution` in `@evelbulgroz/agent-sdlc`.

## Touched surfaces

- execution/verification-page.ts
- execution/verification-page.spec.mjs
- execution/minimal-verification.ts

## Invariants and constraints

- `presentVerificationPage` in `execution/verification-page.ts` is the only verification-page formatter. `runVerification` passes it `stdout`, `stderr`, `exitCode`, `worktreeDir`, and the existing `verify-a<attempt>-<hex>` name. `captureCommand` stays the collector. On success its stderr is empty. On failure both streams come from the thrown exec error.
- `EXECUTOR_INLINE_BYTE_CAP` stays 32000. At or below that byte length of `stdout` concatenated with `stderr`, the returned text is that concatenation and the page path is null.
- Above 32000 bytes the page file is that same concatenation with no label and no inserted separator. A write failure still throws the existing `page-write-failed` message. The test titled `a page write failure stops the attempt and is not retried` keeps that title and its terminal assertion.
- A stream line count is that string split on a newline, and a trailing newline counts as an empty last line. The page-file line count is the split length of `stdout` concatenated with `stderr`, which equals the sum of the two stream counts minus 1. When stdout does not end in a newline, the page file joins the last stdout line and the first stderr line into one line. Per-stream windows still use each stream's own split.
- The model-facing text starts with one repair sentence, then the page path on its own line. Empty stderr has no `stdout` or `stderr` label, so the text ends on the stdout window. Non-empty stderr emits a `stdout` window and then a `stderr` window, each introduced by that label on its own line. Empty stdout emits only the labeled stderr window.
- A stream window longer than 160 lines is the first 40 lines, then `Lines 41-<end> are omitted.`, then the last 120 lines, using that stream's own line count. A stream of 160 lines or fewer is the first 40 lines and the last 120 lines with no seam, overlap included. The repair sentence uses the page file's line count, not one stream's count.
- For a page file of n lines with n greater than 160, the omitted start is 41, the omitted end is n - 120, tailStart is n - 119, readFrom is the greater of 41 and tailStart - 80, and readTo is tailStart - 1. Those line numbers are 1-based and the read range is inclusive. The formatter uses byte length, `split`, and the exit code only.
- The repair sentence sits in the verification feedback. `promptBlocks` block 0 stays byte-identical to the first governor prompt. The tests titled `@ac AC-04 @case AC-04.1 a 12000 byte verification log is inlined in the next prompt` and `@ac AC-04 @case AC-04.2 a 40000 byte verification log is paged and its tail stays in the prompt` keep those titles and their current assertions.
- `execution/minimal-verification.ts` is 351 lines and 12122 bytes before this change. `execution/tool-read.ts` stays 377 lines. `execution/tool-read.spec.mjs` stays 500 lines. Every authored file stays at or under 500 lines and 20480 bytes.
- ARCHITECTURE.md anti-patterns 1 and 4, and the same two items in `reflections.md`, still hold. The omission sentence names a path and line numbers. It does not name a diagnostic. The read request is prompt text. `executeTool` still applies only path containment.

## Public contract impact

None. `execute` still returns `status`, `failureReason`, and `attempts`. `EXECUTOR_INLINE_BYTE_CAP` stays 32000. `EXECUTOR_PAGE_EDGE_LINES` stays 40. `presentPagedText` stays the `read_file` pager.

## Acceptance criteria

1. AC-01: A verification log over 32000 bytes keeps a 120-line tail and names the omitted page range. Given a failing post-hoc command whose combined stdout and stderr exceed 32000 bytes. Then the next governor prompt contains the repair sentence and the page path, that prompt starts with the first governor prompt followed by a newline, and the page file bytes equal stdout concatenated with stderr. Cases: AC-01.1: stderr is empty, stdout is longer than 160 lines, TAIL-SENTINEL sits in the last 120 lines and outside the first 40 and the last 40, the prompt contains TAIL-SENTINEL, the last 40 prompt lines equal the last 40 stdout lines, and the repair sentence matches the long-file sentence in Assumptions for exit code 1; AC-01.2: stdout's last 120 lines contain STDOUT-SENTINEL, stderr is longer than 120 lines and does not contain STDOUT-SENTINEL, and the prompt contains STDOUT-SENTINEL.
2. AC-02: A verification log of 32000 bytes or fewer stays inlined. Given sizedLog(12000) as stdout, empty stderr, and exit code 1. Then the next governor prompt contains that full log, does not contain the executor-pages directory, and does not contain the repair sentence.
3. AC-03: Skipping the page read still allows the edit. Given allowedWritePathPrefixes contains src, a paged verification failure, and the next action is write_file of src/note.txt with content note and no read_file of the page. Then src/note.txt exists with content note, and the governor prompt that requested the write contains the repair sentence.
4. AC-04: The verification pager and its caller stay inside the navigability budget. Given `execution/verification-page.ts`, `execution/verification-page.spec.mjs`, and `execution/minimal-verification.ts` after the change. Then each file is at most 500 lines and at most 20480 bytes, and `EXECUTOR_PAGE_EDGE_LINES` is 40.
5. AC-05: The page line count is the split length of stdout concatenated with stderr. Given stdout and stderr with no character inserted between them. Then the stored text equals that concatenation and any repair sentence names that split length. Cases: AC-05.1: the concatenation is above 32000 bytes, stdout ends with JOIN and no newline, stderr is ERR plus a newline, the page file ends with JOINERR plus a newline, and the repair sentence names the concatenation split length; AC-05.2: the concatenation is above 32000 bytes, stdout ends with a newline, stderr ends with a newline, the page file's last split element is empty, and the repair sentence names that split length; AC-05.3: the concatenation is 32000 bytes or fewer, stdout has no trailing newline, stderr is non-empty, the inlined text glues the junction, and the prompt has no repair sentence.

## Failure defenses

- A page-file write failure remains terminal with reason `page-write-failed` and is not retried.
- Empty stdout and empty stderr at or below 32000 bytes return an empty string and a null page path.
- A stream of 160 lines or fewer does not claim `Lines 41-` are omitted.
- A non-empty stderr does not drop a sentinel that sits in the stdout window.
- Stdout with no trailing newline gains no separator before a non-empty stderr.
- A trailing newline stays an empty last line in the page-file line count.
- The repair sentence uses the concatenation split length, which is one less than the sum of the two stream line counts.
- A write under an allowed prefix with no page read is not returned as an error result.
- Searching the log for a compiler or test marker, or changing `EXECUTOR_PAGE_EDGE_LINES`, fails this spec.

## Verification plan

- `execution/verification-page.spec.mjs` cites `@ac AC-01` with `@case AC-01.1` and `@case AC-01.2` in separate tests, plus `@ac AC-02`, `@ac AC-03`, `@ac AC-04`, and `@ac AC-05` with `@case AC-05.1`, `@case AC-05.2`, and `@case AC-05.3` in separate tests. Each citation has an assert. AC-04 reads the three authored files and asserts line count and byte length, and it asserts `EXECUTOR_PAGE_EDGE_LINES` is 40. AC-05 asserts the page or inlined bytes and the exact split length, including a glued junction and a trailing empty line.
- The existing `execution/minimal-verification.spec.mjs` tests named in the invariants keep their assertions.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- The long-file repair sentence is exactly `The worktree already contains this attempt's writes. Command exited <code>. Full output: <path> (<n> lines). Lines 41-<end> are omitted. Read <path> from line <readFrom> through line <readTo> before changing a file.`
- The short-file repair sentence, used when the page file has 160 lines or fewer, is exactly `The worktree already contains this attempt's writes. Command exited <code>. Full output: <path> (<n> lines).`
- `<code>` is the integer exit code, `<path>` is the workspace-relative page path, `<n>` is the page-file line count, `<end>` is n - 120, `<readFrom>` is the greater of 41 and (n - 119 - 80), and `<readTo>` is n - 120.
- A 120-line tail is positional. A measured 2730-line verification page held the useful diagnostic at line 2666, a 40-line tail began at line 2691, and a 120-line tail begins at line 2611. The formatter does not look for that diagnostic.
- `sizedLog` in `testing/minimal-executor-fixtures.ts` keeps a 40-line tail of 37 `pad-N` lines plus `expected 1`, `expected 2`, and `tests failed`. `failedCommand` keeps `stderr` empty.
- `sameArgv` stays argv equality. No ADR is offered.
