# Intent

Status: retired 2026-12-27 (implemented on `7633b2b`). This file is no longer a `check-spec` goal.

## Goal

Give the pinned task brief the same standing completion and citation rules the vendor prompt already states, index each scoped file by path, blob id, and UTF-8 byte length instead of copying its body, and let one pinned `read_file` call return up to 65536 bytes. Codex receives those rules because its stdin prompt embeds the brief. The pinned API admission check still requires that same brief.

## Non-goals

- Do not enable a shell, web search, plugins, code mode, unified exec, or a writable checkout.
- Do not change the completion object `{ kind: "complete", summary }`, the Codex preamble in `workflow/task-segment-handoff.ts`, or `PACKET_MAX_BYTES`.
- Do not copy a host `AGENTS.md` into the brief. The standing text is the completion sentence and `citationRule`.
- Do not change the minimal-executor prompt, its line-window `read_file`, `propose_edit` content maximum, or `list_paths` paging.
- Do not drop `standingRules` or a file entry to make an oversized brief fit.

## Owning context

workflow

## Touched surfaces

- workflow/pinned-task-brief.ts
- workflow/pinned-task-brief.spec.mjs
- workflow/pinned-candidate-tools.ts
- workflow/pinned-candidate-tools.spec.mjs
- testing/registered-api-fixture.mjs
- testing/pinned-brief-fixture-assertions.spec.mjs

## Invariants and constraints

- `standingRules.completion` is exactly `Declare complete only when every file that must exist is present at its declared path in the candidate, every file that must be absent is absent, and every assigned check has been run by its check ID.`
- `standingRules.citation` is `citationRule` from `execution/ac-author-feedback.ts` applied to `specification.acceptanceCriteria`, including the empty string when that function returns no text.
- A text entry keeps `path`, `state` `text`, and `blobSha`. `byteLength` is `Buffer.byteLength` of the blob's UTF-8 text. An absent `create-text` entry stays `{ path, state: "absent" }` with no `byteLength`.
- `standingRules` is set on the brief object before the first `boundedJson` call. That call still runs while `files` is empty. Each accepted file is appended to that same array, and `boundedJson` runs again after the append. The cap counts `standingRules` and every entry included so far.
- For each text file, `buildPinnedTaskBrief` calls `assertAuthoritativeInputSafe` on that file's text inside the collection loop, before the stored entry is built without `content`. The final `assertAuthoritativeInputSafe(brief)` stays and does not see omitted bodies. A bearer-style secret whose indexed brief still fits throws `INVALID_CONTRACT` from the per-file call.
- Serialized brief JSON over 65536 bytes still throws `INPUT_OVERSIZED`. The implementation does not drop `standingRules` or a file entry to get under the cap.
- An AC-04.2 long path is 4096 characters: seventeen slash-separated segments of 240 ASCII letters, so each segment is within `NAME_MAX` and `ExactImplementationPathSchema` accepts it. Sixteen such paths serialize to 67057 bytes, and listing them in `readablePaths` makes `.agents/sdlc-host.json` 66338 bytes. `loadHostProfile` rejects a profile above 65536 bytes, so that sixteenth path cannot be approved. The approved set keeps fifteen of those paths and adds one 3294-character path: the same 240-letter prefix, twelve segments of 240 `b` letters, and a final segment of 161 `b` letters. Those sixteen paths are distinct, are context paths rather than edits, are listed exactly in `readablePaths`, sit under `allowedPathPrefixes` and the task `pathPrefixes`, and are not secret paths. Each names an empty text blob. Draft sections do not repeat those paths. The host profile that lists them is 65536 bytes. Sixteen stored entries of `path`, `state` `text`, a 40-character `blobSha`, and `byteLength` 0 serialize to 66255 bytes, already over 65536, so the call throws `INPUT_OVERSIZED` and not `OPERATION_NOT_PERMITTED`.
- `read_file` `limitBytes` accepts 1 through 65536. `65537` is `INVALID_TOOL_REQUEST`. The UTF-8 page boundary still returns `PAGE_TOO_SMALL_FOR_CHARACTER`.
- That maximum lives only on `pinnedCandidateToolArguments.read_file` in `workflow/pinned-candidate-tools.ts`. `workflow/task-segment-mcp.ts` advertises that same zod object through `z.toJSONSchema` and does not declare its own 8192 maximum. Its `MAX_BODY` is the HTTP request cap, `6 * PACKET_MAX_BYTES + 8192`, not a tool-result cap. `readRouteTreeEntry` passes the blob size as `maxBuffer`, and a blob over `PACKET_MAX_BYTES` is already `oversize`, so a 9000-byte text blob is readable. The `maxBuffer: 8192` in `stageText` is the git index subprocess. Those files stay unedited.
- `workflow/task-segment-handoff.ts` is not edited. Its 8192 cap is the completion `summary`, not `read_file`. The preamble stays byte-for-byte.
- A criterion that `parseAcceptanceCriterion` accepts with no `Cases` group makes `standingRules.citation` contain `<id> has no cases.` and `Do not add @case.` An empty criteria list yields `''`. An unparseable entry does not contain `has no cases.` AC-01.3 uses one parsed criterion with no `Cases` group. The citation sentence itself contains `@case`, so AC-01.3 does not forbid that substring.
- `workflow/pinned-task-brief.spec.mjs` and `testing/pinned-brief-fixture-assertions.spec.mjs` are new files. `buildPinnedTaskBrief` is currently asserted in `testing/registered-api-fixture.mjs` and `testing/registered-parent-closure-fixture.mjs`, not in a workflow spec. AC-01 and AC-04 are proved by the new workflow spec.
- The standing-rules task's AC-01 assertions do not read a `content` property. The file-index task removes `content`. Each task leaves `pnpm run test:unit` green.

## Public contract impact

The pinned brief JSON gains `standingRules` and replaces copied file text with `byteLength`. The Codex stdin prompt changes only because it embeds that brief. The pinned `read_file` tool schema maximum changes from 8192 to 65536. The completion schema, sandbox flags, and minimal-executor request body stay as they are.

## Acceptance criteria

1. AC-01: The pinned brief carries the completion sentence and the citation rule, and each text file entry includes byteLength. Given buildPinnedTaskBrief for an in-progress pinned task whose candidate has one replace-text file and one assigned criterion that has a case. Then the text entry includes blobSha and byteLength equal to the UTF-8 byte length of that blob, standingRules.completion is the sentence named in Invariants, and standingRules.citation equals citationRule applied to specification.acceptanceCriteria. Cases: AC-01.1: the text entry includes blobSha and byteLength and the assertion does not read content; AC-01.2: Given an edit whose candidate file is absent and whose mode is create-text. Then that entry is path plus state absent and has no byteLength; AC-01.3: Given one criterion that parseAcceptanceCriterion accepts and that has no Cases group. Then standingRules.citation contains that id followed by " has no cases." and contains "Do not add @case".
2. AC-02: A pinned read_file call can return up to 65536 bytes. Given a pinned candidate text file of 9000 ASCII bytes. Then read_file with limitBytes 9000 returns that whole file and nextOffset null, and limitBytes 65537 is rejected with reason INVALID_TOOL_REQUEST. Cases: AC-02.1: the 9000 byte file returns in one page with nextOffset null; AC-02.2: limitBytes 65537 is reason INVALID_TOOL_REQUEST; AC-02.3: Given the existing multibyte candidate file and limitBytes 1 at offset 0. Then the reason is PAGE_TOO_SMALL_FOR_CHARACTER.
3. AC-03: The registered API fixture stops requiring inlined brief file text. Given testing/registered-api-fixture.mjs after the fixture task. Then that file asserts byteLength and standingRules.completion, no expression reads the content property of a files.find brief entry, and the file does not expect code INPUT_OVERSIZED for a body of 65536 x characters. Cases: AC-03.1: the bearer-style secret assertion still expects code INVALID_CONTRACT.
4. AC-04: The pinned brief indexes file text instead of copying it. Given buildPinnedTaskBrief for a replace-text file of 65536 x characters. Then that entry has byteLength 65536, has no content property, and the call returns a brief. Cases: AC-04.1: Given a scoped file whose text is a bearer-style Authorization header with 24 a characters and whose indexed brief still fits. Then buildPinnedTaskBrief throws code INVALID_CONTRACT from the per-file scan; AC-04.2: Given the sixteen approved context paths named in Invariants. Then buildPinnedTaskBrief throws code INPUT_OVERSIZED and does not throw OPERATION_NOT_PERMITTED; AC-04.3: Given the existing exact-bytes fixture file. Then byteLength equals the UTF-8 byte length of that file.

## Failure defenses

- A scoped file that matches the bearer secret scanner still throws `INVALID_CONTRACT` after its body is no longer stored in the brief.
- A serialized brief over 65536 bytes throws `INPUT_OVERSIZED` without omitting `standingRules` or a file entry.
- `limitBytes` 65537 is `INVALID_TOOL_REQUEST`, and a one-byte page that would split a multibyte character is still `PAGE_TOO_SMALL_FOR_CHARACTER`.
- An absent `create-text` path stays an absent entry, and a stale candidate revision is still rejected by the existing tool checks.
- The fixture task removes the assertions that would go red when file bodies leave the brief, and the standing-rules task does not require the content property to remain.
- A secret is scanned from the file text inside the loop. Omitting `content` and scanning only the finished brief is not a successful implementation.

## Verification plan

- AC-01 is proved by the new file `workflow/pinned-task-brief.spec.mjs` through `buildPinnedTaskBrief`. Those assertions do not read `content`.
- AC-02 is proved by `workflow/pinned-candidate-tools.spec.mjs`. The MCP schema moves with the same zod object, so the proof does not edit `workflow/task-segment-mcp.ts`.
- AC-03 is proved by the new file `testing/pinned-brief-fixture-assertions.spec.mjs`, which reads `testing/registered-api-fixture.mjs`.
- AC-04 is proved by `workflow/pinned-task-brief.spec.mjs`.
- Each task runs `pnpm run test:unit`. The file-index task keeps the AC-01 tests green after `content` is removed.

## Unresolved questions

_None_

## Assumptions

- The four slices run in order: standing rules and byteLength while file text is still copied, then the read page, then the fixture seam, then removal of file text. That order keeps `pnpm run test:unit` green after every task only because the standing-rules tests never require `content`.
- `citationRule` is imported and not edited. The host `AGENTS.md` is left out because it is not approved task context and can exceed the brief cap.
- `workflow/pinned-task-brief.ts`, `workflow/pinned-candidate-tools.ts`, and `workflow/task-segment-handoff.ts` are each under 20480 bytes before this change. The largest is `workflow/task-segment-handoff.ts` at 9676 bytes, and it stays unedited.
- The per-file secret scan and the single `read_file` schema are specified in Invariants. No review question is left open.
