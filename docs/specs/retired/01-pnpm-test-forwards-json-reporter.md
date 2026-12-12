# Intent

Status: retired 2026-12-12 (implemented on `74c3e24`, with the filter-named-run separator on `3d4749a`). This file is no longer a `check-spec` goal.

## Goal

When a filtered pnpm acceptance-evidence command or targeted verification command appends script arguments, insert exactly one `--` after the script name only when that script is not invoked through `run`. The shorthand `pnpm --filter <name> test` needs the separator so pnpm 9 forwards `--reporter=json` to Vitest and then strips the separator. `pnpm --filter <name> run <script>` already forwards script arguments on pnpm 9 and pnpm 11, and a `--` on that form is passed through to Vitest, which then ignores `--reporter=json`. Vitest JSON on stdout is the evidence the title binder reads, including when a later posttest script prints TAP. Jest still ends with one `--json`. A shorthand `node --test` script receives `--` before its paths and no reporter token. A `run` command receives its paths and no `--`. A command with no appended script arguments gains no lone `--`.

## Non-goals

- Passing `productEvidence.commands.unit.argv` from `resolveTaskVerificationContext` or the task executor into `resolveAcceptanceEvidenceCommand`. That registered command stays on the later product checkpoint. A host unit command that writes JUnit to a file, inherits stdio, and keeps `{reportPath}` literal would replace the stdout JSON titles the binder reads.
- Editing `execution/tool-commands.ts` or `execution/tool-commands.spec.mjs`. The allowlist already accepts one leading `--` on a filtered test evidence suffix, and the spawned argv stays the recorded argv.
- Selecting package e2e specs onto a unit script.
- Changing `parseTestExecutionEvidence`.
- Editing the fitness-app repository, its package scripts, or its Vitest config.
- Adding a test, a comment, or a title change in `execution/task-verification-plan.spec.mjs`.
- Raising the 500-line or 20480-byte file ceiling.
- Publishing the acceptance-evidence repair text on the terminal `TASK_EXECUTION_FAILED` message. That belongs to `docs/specs/retired/02-evidence-failure-keeps-the-binder-summary.md`.
- Inserting scored evidence files into the implementer task header. That belongs to `docs/specs/retired/04-task-header-names-the-evidence-file.md`.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- execution/pnpm-script-args.ts
- execution/task-verification-plan.ts
- execution/task-verification-plan.spec.mjs
- execution/task-verification-pnpm.spec.mjs

## Invariants and constraints

- `execution/pnpm-script-args.ts` owns the separator. It inserts `--` only when the appended script-argument list is nonempty and the script is not selected by the pnpm verb `run`. A `--filter` or `-F` value equal to `run` is a package selector, not that verb. A `run` command appends paths and at most one trailing reporter and drops a carried `--`. A reporter token the argv already contains is not appended again, and the one remaining copy is last.
- Place that separator immediately after `test` in `pnpm --filter <name> test`. Do not place it after `test:unit` or `test:e2e` in `pnpm --filter <name> run <script>`.
- A selected script whose text contains `&&` still returns the verification command with no `--`, no spec path, and no reporter.
- When `resolveAcceptanceEvidenceCommand` is called with a registered argv array, it still returns that array verbatim, including a `{reportPath}` token. `resolveTaskVerificationContext` and the task executor still omit that argument.
- An exact `pnpm run test:unit` verification command with no appended script arguments is returned unchanged.
- Package e2e specs stay off a unit runner. A task whose only authored tests are e2e specs that the unit script cannot run still gets a null targeted command and a null evidence command. A mixed task still places only the unit spec on the unit script.
- A built Vitest evidence argv ends with exactly one `--reporter=json` and contains no earlier `--reporter=json`. A built Jest evidence argv ends with exactly one `--json`, contains no earlier `--json`, and contains no `--reporter=json`. Both counts hold when the targeted argv or the verification command already contains that reporter token. A registered argv is returned verbatim, including when it already contains a reporter token. A `node --test` command gets neither reporter token.
- `execution/task-verification-plan.ts` stays at or under 500 lines and 20480 bytes.
- `execution/task-verification-plan.spec.mjs` stays at or under 500 lines and 20480 bytes. Existing test titles stay byte-for-byte identical. Shorthand argv literals gain `'--'` before an appended spec path. `run` argv literals do not.
- New `@ac` and `@case` tests go in `execution/task-verification-pnpm.spec.mjs`. Each new test title has exactly one `@case` id, and its body contains a direct `assert.` call. Case ids AC-06.1 through AC-06.7 and AC-07.1 through AC-07.2 are absent from that file until those tests are added. The existing title `pnpm forwards the targeted file and JSON reporter before posttest TAP output` stays unchanged and gains no `@ac` tag. Do not reuse AC-20, which that fixture already prints.
- Every touched file stays within 500 lines and 20480 bytes.

## Public contract impact

Shorthand filtered pnpm acceptance-evidence and targeted verification argvs gain one `--` before appended script arguments. `pnpm run` argvs append those arguments with no `--`. A built Vitest evidence argv ends with exactly one `--reporter=json`. A built Jest evidence argv ends with exactly one `--json`. `parseTestExecutionEvidence`, the command allowlist, CLI flags, and exit codes stay unchanged. Host product-evidence unit commands stay on the product checkpoint and are not substituted into the acceptance-evidence command. A caller that already passes a registered unit argv still receives that argv unchanged.

## Acceptance criteria

1. AC-06: Appended pnpm script arguments follow one separator on the shorthand form. Given a filtered pnpm verification command whose selected script is a single Vitest, Jest, or node test command and whose text has no `&&`. Then a shorthand command whose script is not invoked through `run` contains exactly one `--` immediately after the script name and before the first appended path, a `run` command appends those paths with no `--`, a Vitest script ends with exactly one `--reporter=json` and contains no earlier copy, a Jest script ends with exactly one `--json` and contains no `--reporter=json`, both counts hold when the targeted argv already contains that reporter token, and a node test script adds no reporter token. Cases: AC-06.1: Vitest script `test` on command `pnpm --filter @fixture/example test` with authored `src/ui/Page.spec.tsx` yields exactly `pnpm`, `--filter`, `@fixture/example`, `test`, `--`, `src/ui/Page.spec.tsx`, `--reporter=json`, and the targeted command for that input is the same argv without `--reporter=json`; AC-06.2: Vitest `test:e2e` yields exactly `pnpm`, `--filter`, `@fixture/example`, `run`, `test:e2e`, `e2e/session-data-sources.spec.ts`, `e2e/session-actions.spec.ts`, `--reporter=json`, and that argv contains no `--`; AC-06.3: Jest `test:e2e` yields that same prefix through the two e2e paths and then exactly one `--json`, with no `--` and no `--reporter=json`; AC-06.4: `node --test` places `--` before `src/ui/Page.spec.tsx` on the shorthand targeted command, places the two e2e paths on the `test:e2e` evidence command with no `--`, and neither argv contains a reporter token; AC-06.5: a targeted Vitest `test:unit` command is exactly `pnpm`, `--filter`, `@fixture/example`, `run`, `test:unit`, `src/ui/Page.spec.tsx`, and the evidence command that appends `--reporter=json` contains no `--`; AC-06.6: a compound script containing `&&`, a caller-supplied registered argv `pnpm`, `run`, `test:unit` with or without `{reportPath}`, and an exact `pnpm run test:unit` command with no appended script arguments are each returned unchanged and gain no `--`; AC-06.7: Vitest script `test` on command `pnpm --filter @fixture/example test --reporter=json` with authored `src/ui/Page.spec.tsx` yields exactly `pnpm`, `--filter`, `@fixture/example`, `test`, `--`, `src/ui/Page.spec.tsx`, `--reporter=json`, and passing `pnpm`, `--filter`, `@fixture/example`, `run`, `test:e2e`, `--`, `e2e/session-data-sources.spec.ts`, `e2e/session-actions.spec.ts`, `--json` through the separator helper returns that argv without `--`, with exactly one `--json`, and with no `--reporter=json`.
2. AC-07: A real pnpm process delivers the JSON reporter to the package script. Given a temporary workspace whose `test` script strips one leading `--` when pnpm forwarded it, asserts the remaining argv equals `src/history.spec.ts` and `--reporter=json`, and prints one Jest-shaped JSON result, and whose `posttest` script prints TAP for the title `unrelated posttest`. Then the script accepts that path and reporter, stdout still contains the posttest TAP, and parsed test-execution evidence has format `json` with exactly one passed test titled `@ac AC-20 @case AC-20.1 returns points`. Cases: AC-07.1: the verification command is `pnpm`, `--filter`, `@fixture/evidence`, `test`, with no `run` token, and the resolved argv contains exactly one `--` immediately after `test`; AC-07.2: the verification command is `pnpm`, `--filter`, `@fixture/evidence`, `run`, `test`, and the resolved argv appends `src/history.spec.ts` and `--reporter=json` with no `--`.

## Failure defenses

- An evidence argv that appends `--reporter=json` with no preceding `--` on shorthand `pnpm test` leaves the reporter on pnpm 9, so the binder reads posttest TAP and reports the Vitest cases as not executed.
- Treating a `--filter` or `-F` value named `run` as the pnpm verb omits `--` on that shorthand form, so pnpm 9 keeps `--reporter=json`.
- A `run` command that gains a `--` before `--reporter=json` makes Vitest print the pretty reporter, so the binder reads posttest TAP.
- A command with no appended script arguments gains no lone `--`.
- A compound `&&` script gains no `--`, no spec path, and no reporter.
- A caller-supplied registered argv, including one that contains `{reportPath}`, is returned unchanged.
- Package e2e paths stay off the unit script.
- The command allowlist file stays unchanged.
- The real pnpm fixture uses the existing `runCommandTool` deadline.
- Extending a targeted argv that already contains `--` does not insert a second `--`. A `run` argv loses a carried `--`.
- Extending an argv that already contains `--reporter=json` or `--json` does not append a second copy of that token.

## Verification plan

- In `execution/task-verification-plan.spec.mjs`, insert `'--'` before each appended spec path on shorthand commands only: the shorthand Vitest targeted command, the shorthand `node --test` targeted command, the Vitest, Jest, and `node --test` shorthand evidence commands, and the unit evidence command spread from `FILTER`. Leave both Vitest `test:unit` targeted commands, the Vitest `test:unit` evidence command, and the `test:e2e` base without `'--'`. Leave every test title unchanged. Add no test and no comment in that file.
- Add seven argv-shape tests and two real pnpm process tests to `execution/task-verification-pnpm.spec.mjs`. Titles cite `@ac AC-06` with one of `@case AC-06.1` through `@case AC-06.7`, or `@ac AC-07` with `@case AC-07.1` or `@case AC-07.2`. Each new test body calls `assert.` directly. AC-06.7 resolves the Vitest command that already contains `--reporter=json` through `resolveAcceptanceEvidenceCommand`, and passes the `run` argv that already contains `--` and ends with `--json` through the separator in `execution/pnpm-script-args.ts`, which returns that argv without `--` and with exactly one `--json`. Do not add AC-06.7 to `execution/task-verification-plan.spec.mjs`.
- AC-07.1 and AC-07.2 each build a temporary workspace, resolve the evidence command, assert that resolved argv, and spawn it through `runCommandTool` the way the existing pnpm fixture does. Assert exit code 0, stdout matching `unrelated posttest`, `testExecutionEvidence.format` equal to `json`, and one passed test whose title is `@ac AC-20 @case AC-20.1 returns points`. AC-07.1 asserts exactly one `--` immediately after `test`. AC-07.2 asserts the resolved argv contains no `--`. The shared fixture strips one leading `--` when the spawned script receives it. The existing fixture title stays unchanged and its script still asserts `process.argv` with no leading `--`. One process run accepts either pnpm 9, which strips that separator, or pnpm 11, which forwards it.
- `appendPnpmScriptArgs(['pnpm', '--filter', 'run', 'test'], [path], '--reporter=json')` yields exactly one `--` immediately after `test`. `appendPnpmScriptArgs(['pnpm', '--filter', 'run', 'run', 'test'], [path], '--reporter=json')` appends that path and reporter with no `--`. The same shorthand separator applies to `pnpm -F run test`.
- Run `pnpm run test:unit` from this repository. The task verification command is exactly `pnpm`, `run`, `test:unit`.
- Leave `execution/tool-commands.ts` and `execution/tool-commands.spec.mjs` unchanged, including the tests that already accept `test -- src/feature.spec.ts --reporter=json`.

## Unresolved questions

_None_

## Assumptions

- pnpm 9 shorthand `pnpm --filter <name> test -- <path> --reporter=json` strips `--` and forwards the path and the reporter. The same separator on `pnpm run`, and both forms on pnpm 11, is forwarded into the script. Vitest 3 treats a leading `--` as the end of its own options and then ignores `--reporter=json`.
- This repository's host profile declares no `productEvidence`, so this goal has no obligations file.
- The terminal error text and the task-header evidence file are separate goals. This goal only changes the argv the binder runs.
- The command allowlist already accepts the `--` form, so the proof is the resolved argv and the spawned script's argv.
