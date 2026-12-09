# Intent

Status: retired 2026-12-08 (implemented on `4e406aa`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

A failed evidence operation with matching hashes returns its stored completion and does not spawn again. The checkpoint error keeps `failureReason` `evidence-cases-failed` and includes the failed case message, truncated to 500 characters, in the error message and in `metadata.caseMessage`. A new `treeSha` still produces a new operation id, so a repair runs the command again.

Fitness-app run `2026-11-28-conditioning-delete-cleanup` failed `evidence-failed` after Playwright timed out clicking `a[href="/app/sessions/22222222-2222-2222-2222-222222222222"]`. The sessions page waits for the list and for `POST /conditioning/aggregate`. Later attempts on the same operation id threw `evidence-operation-not-reusable` and did not run Playwright again. The durable failure reason stayed `evidence-cases-failed`, and the implementer repair prompt received that code without the locator text. `execution/minimal-executor.ts` feeds `error.message` back as the repair prompt. This spec does not edit that file.

## Non-goals

- Do not resume run `2026-11-28-conditioning-delete-cleanup`.
- Do not edit fitness-app route mocks or the sessions page.
- Do not edit `execution/task-executor.ts`, `execution/minimal-executor.ts`, or any other `execution/task-*.ts` file.
- Do not add a message field to the evidence report schema in `policy/contracts`.
- Do not put the case text into `invocation.failureReason`. That field stays in the existing closed set.
- Do not store raw command stdout in the durable failure reason.
- Do not pass `--skip-canary`, and do not qualify the canary in this change.

## Owning context

`host/evidence-port.ts` in agent-sdlc.

## Touched surfaces

- host/evidence-port.ts
- host/evidence-port.spec.mjs
- workflow/quality-checkpoints.ts
- workflow/quality-checkpoints.spec.mjs

## Invariants and constraints

- The test title `reuses only a completed matching receipt without running again` stays. A passed completion is reused, `reused` is true, and the command runs once. Changing `candidateRevision` on the next call still rejects with `evidence-operation-id-conflict`.
- The test title `rejects replay of a reserved operation after crash without running again` stays. Status `reserved` with no completion still rejects with `evidence-operation-not-reusable`, and the command run count stays 0.
- The test title `reserves before the injected command run and publishes raw byte hashes` stays.
- A matching replay whose previous status is `failed`, whose completion receipt status is `failed`, and whose request, binding, adapter, worktree, and argv hashes match returns that completion with `reused` true. It does not spawn, and it does not throw `evidence-operation-not-reusable` or `artifact-directory-not-fresh`.
- A replay whose hashes differ still throws `evidence-operation-id-conflict`.
- Status `reserved` and status `interrupted` still throw `evidence-operation-not-reusable` when the completion cannot be reused under the passed-receipt rule.
- The fresh failed run writes one message string to `failed-case-messages.txt` in the operation artifact directory. Take `CommandCaseResult` entries whose `outcome` is `failed`, in array order. Join their `message` strings with one U+000A between entries and with no added leading or trailing U+000A. Do not trim a message. Zero failed entries produce the empty string. Truncate with `slice(0, 500)` on UTF-16 code units, then write those characters as UTF-8 with no BOM and no extra trailing byte. A 600-character string of `m` is the first 500 `m` characters. An empty string writes a zero-byte file. The fresh run always writes the file.
- Reuse reads that file and does not spawn. A missing file and a zero-byte file both yield the empty string and still return the failed completion with `reused` true. Any other file is decoded as UTF-8. Invalid UTF-8 yields the empty string and still returns the failed completion. Do not trim, strip a trailing newline, or re-join. If the decoded string is longer than 500 code units, `slice(0, 500)`. `failedCaseMessages` equals that one string. It is not an array and not a second encoding of the same text.
- `invocation.failureReason` for a failed case report stays `evidence-cases-failed`. The closed set of durable failure reasons does not gain the locator text.
- `executeCheckpointObligations` still throws `TASK_EXECUTION_FAILED` when `receipt.status` is not `passed`. `metadata.failureReason` stays `evidence-cases-failed`. `metadata.caseMessage` is the failed case message truncated to 500 characters. The `Error` message includes that same truncated text, because the implementer reads `error.message`.
- The operation id stays `evidence-` plus the first 48 hex characters of `sha256({ binding, group })`. `qualityTaskBinding` still sets `treeSha` to `task.targetTreeSha` and `checkpointId` to `task-${taskId}-${targetTreeSha}`. Two different tree shas therefore produce two operation ids.
- `host/evidence-port.ts`, `workflow/quality-checkpoints.ts`, and their spec files are outside `boundedPlanningHash`. Each stays at or under 500 lines and 20480 bytes.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. The evidence receipt status and the durable `failureReason` values stay as they are. The case message is one raw UTF-8 string on the in-memory result and on the checkpoint error, plus that same string in `failed-case-messages.txt`.

## Acceptance criteria

1. AC-01: A failed matching operation is returned and not run again. Given a first `executeEvidence` whose command case outcome is `failed` and whose case message is `Could not load sessions`, and a second call with the same request, binding, adapter, worktree, and argv. Then the second result has `reused` true, the command run count is 1, `receipt.status` is `failed`, and `failedCaseMessages` equals the string `Could not load sessions`. Cases: AC-01.1: the failed completion is reused and the message equals that string; AC-01.2: Given the same failed completion and a second call whose argv hash differs. Then the second call rejects with `evidence-operation-id-conflict` and the run count stays 1; AC-01.3: Given two failed cases in order whose messages are `Could not load sessions` and `Timed out`. Then the file bytes are the UTF-8 of those messages joined by one U+000A, with no BOM and no extra trailing byte, and `failedCaseMessages` equals that string; AC-01.4: Given reuse when `failed-case-messages.txt` is missing. Then `reused` is true, `failedCaseMessages` equals the empty string, and the run count stays 1; AC-01.5: Given reuse when that file has zero bytes. Then `reused` is true, `failedCaseMessages` equals the empty string, and the run count stays 1.
2. AC-02: The checkpoint error carries the truncated case message and the closed failure reason. Given `executeCheckpointObligations` whose evidence result has `receipt.status` `failed`, `invocation.failureReason` `evidence-cases-failed`, and failed case message `Timed out waiting for locator a[href="/app/sessions/22222222-2222-2222-2222-222222222222"]`. Then the thrown error has code `TASK_EXECUTION_FAILED`, `metadata.failureReason` is `evidence-cases-failed`, `metadata.caseMessage` equals that locator sentence, and `error.message` contains that sentence. Cases: AC-02.1: the locator sentence is on the error message and on `metadata.caseMessage`; AC-02.2: Given the case message is 600 `m` characters. Then `metadata.caseMessage` is 500 characters and `metadata.failureReason` is still `evidence-cases-failed`.
3. AC-03: A new tree sha produces a new evidence operation id. Given one task id and two `qualityTaskBinding` results whose `targetTreeSha` values differ and whose other binding inputs match. Then the two bindings have different `treeSha` values, different `checkpointId` values, and different `sha256` values. Cases: AC-03.1: the two bindings hash differently.

## Failure defenses

- Throwing `evidence-operation-not-reusable` for a failed completion with matching hashes is not a success.
- Writing JSON, a length prefix, a BOM, or an extra trailing U+000A that the joined message does not already contain is not a success.
- Treating a zero-byte file as a missing completion, or trimming the decoded string, is not a success.
- Spawning the command again into the same artifact directory for that failed completion is not a success.
- Making the reserved-crash test return a completion, or making the passed-reuse test run the command twice, is not a success.
- Putting the locator text into `invocation.failureReason` is not a success.
- Leaving `error.message` as `Checkpoint obligations did not pass` with the locator only in metadata is not a success. The implementer reads the message.
- Editing `execution/minimal-executor.ts` so that it reads metadata is outside this change.
- Reusing one operation id across two `targetTreeSha` values is not a success.

## Verification plan

- `host/evidence-port.spec.mjs` proves AC-01. The three existing titles named in the invariants stay and still pass. Each new title cites `@ac AC-01` and exactly one `@case`.
- `workflow/quality-checkpoints.spec.mjs` proves AC-02 and AC-03. Each new title cites one `@ac` and exactly one `@case`. AC-03 imports `qualityTaskBinding` and `sha256` and does not spawn a command.
- Exception to the package done bar: task `verificationCommand` stays `["pnpm", "run", "test:unit"]` because the manifest accepts one `pnpm run` script argv, this host has no `commandPolicy.repositoryScripts`, and execution allows that unfiltered argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a task argv, and this change does not add a host repository script.

## Unresolved questions

_None_

## Assumptions

- On 2026-11-28, a failed command sets invocation status to `failed` and, when the report cases failed, sets `failureReason` to `evidence-cases-failed`. `synthesizeCommandReport` copies the case outcome into the report and does not copy `CommandCaseResult.message`. The receipt schema has no message field.
- The reuse guard rejects when `previous.status` is not `completed` or `receipt.status` is not `passed`. A failed completion therefore hits `evidence-operation-not-reusable` before the fresh-directory check. Returning it avoids `artifact-directory-not-fresh`.
- `quality-checkpoints.ts` sets `operationId` from `sha256({ binding, group })`. `qualityTaskBinding` includes `treeSha: task.targetTreeSha`. A repair that changes the tree already gets a new operation id. The not-reusable throw is the same operation id on an unchanged tree.
- `execution/minimal-executor.ts` around the checkpoint `catch` uses `error.message` as the repair feedback. That file is not in the `execution/task-*.ts` canary set, and this spec still does not edit it.
- Playwright stdout is not stored in the durable failure reason today. Unclassified exception text goes only to the diagnostics callback. The case message is built from `CommandCaseResult.message` on a fresh run and is the decoded `failed-case-messages.txt` string on reuse.
