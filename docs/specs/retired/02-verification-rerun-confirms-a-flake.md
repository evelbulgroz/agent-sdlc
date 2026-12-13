# Intent

Status: retired 2026-12-13 (implemented on `0b32c22`). This file is no longer a `check-spec` goal.

## Goal

When the current attempt already ran a verification argv and that command exited 0, and the post-hoc `runVerification` of the same argv exits non-zero, the executor runs that failed argv once more, through `runVerification`, without a model call. The extra pass executes only that argv. It leaves commands that already exited 0 in the first pass unexecuted, and it leaves the acceptance evidence command unexecuted unless that command is the failed argv. Exit 0 continues as a passed verification. A second non-zero exit consumes the attempt and feeds back that second result. An attempt that never saw that argv exit 0 does not get the extra run.

## Non-goals

- Do not search stdout or stderr for a test name, `error TS`, `FAIL `, or `Failed Tests`.
- Do not add an attempt past `MINIMAL_MAX_ATTEMPTS` of 3, and do not raise `MINIMAL_TOOL_CALL_CAP` or the 60-minute wall.
- Do not rerun an argv a third time inside one `finishAttempt`.
- Do not resume later commands in `verificationArgv` after the failed argv, including a later acceptance evidence command.
- Do not treat an exit 0 from an earlier attempt, or an exit 0 of a different argv, as authorization to rerun.
- Do not change `repairFeedback`, evidence-summary precedence, or the authored-path write guard.
- Do not add a verification-page formatter. Paging stays inside `runVerification`. The page formatter belongs to `docs/specs/retired/01-verification-log-keeps-its-tail.md`.
- Do not edit the implementer role JSON or `promptBlocks` block 0.

## Owning context

`execution` in `@evelbulgroz/agent-sdlc`.

## Touched surfaces

- execution/verification-retry.ts
- execution/verification-retry.spec.mjs
- execution/minimal-executor.ts

## Invariants and constraints

- `confirmVerification` in `execution/verification-retry.ts` is what `finishAttempt` calls in place of `runVerification`. Its first call uses the same store, clock, input, and attempt, and the named export `observeVerificationExec` around the original `execCli`.
- During that first call only, `observeVerificationExec` records each invocation. `captureCommand` still catches throws and still applies this same status rule. A returned value is recorded as exit 0 and returned unchanged. A throw records `status` when that value is an integer, including 0, and records 1 when `status` is missing or not an integer, then throws that same error object. The observer does not read stdout or stderr. The failed argv is the last recorded argv whose exit is not 0.
- If that first result is `ok`, or `terminal`, or no command was executed, `confirmVerification` returns it. Preparation failure and `page-write-failed` take this path.
- A prior success is a `run_allowlisted_command` in `toolCalls.slice(attemptStart)` whose argv, rebuilt as `[parameters.command, ...parameters.args]`, passes `sameArgv` against the failed argv, whose `result.exitCode` is the number 0, and whose result has no `error`. `attemptStart` is `toolCalls.length` at the start of `runAttempt`, before the model loop. Earlier attempts stay in `toolCalls` and do not count.
- When a prior success exists, `confirmVerification` calls `runVerification` one more time with the original `execCli` and an input whose `verificationCommands` is only the failed argv. That input's `acceptanceEvidenceCommand` is the failed argv when `sameArgv` matches the original evidence command, and otherwise null. The call returns that second result. It does not call `runVerification` a third time. The second call uses the existing paging, evidence, and `recordVerification` path for that one argv.
- Exit 0 from the second call continues through the existing evidence check. A failing `completionValidator` still returns `evidence-failed` through `repairFeedback`. Exit non-zero uses the second result's `output` as the attempt feedback and consumes the attempt as `verification-failed` does today.
- The governor is not called for either `runVerification` pass. `MINIMAL_MAX_ATTEMPTS` stays 3, `MINIMAL_TOOL_CALL_CAP` stays 150, and `MINIMAL_ATTEMPT_WALL_MS` stays 60 minutes.
- The test titled `@ac AC-05 verification retries stop after two further attempts` keeps that title and its assertions: status `failed`, `failureReason` `verification-failed`, attempts 3, and 3 governor calls.
- `execution/minimal-executor.ts` is 455 lines and 19146 bytes before this change. The new decision stays in `execution/verification-retry.ts`. Every authored file stays at or under 500 lines and 20480 bytes.
- ARCHITECTURE.md anti-pattern 1 still holds. Equality is `sameArgv` on the argv array. The write guard stays path containment.

## Public contract impact

None for `execute`. `execute` still returns `status`, `failureReason`, and `attempts`. A confirmation exit 0 does not add an attempt. A confirmation exit non-zero does not add an attempt beyond the current budget. `observeVerificationExec` is the new exec wrapper.

## Acceptance criteria

1. AC-01: A second post-hoc run that exits 0 accepts the verification without another model call. Given one verification argv `pnpm run test:unit`, a `run_allowlisted_command` in this attempt with that argv and exit code 0, a first post-hoc exit 1, and a second post-hoc exit 0. Then the governor is called only for the model actions. Cases: AC-01.1: the script is that command then complete, there is no completion validator, and execute returns status completed, attempts 1, and 2 governor calls; AC-01.2: maxSourceEditIterations is 1, the completion validator returns pass false with summary EVIDENCE-SENTINEL, and execute returns status failed, failureReason evidence-failed, and attempts 1; AC-01.3: verificationCommands are pnpm run typecheck then pnpm run test:unit, the acceptance evidence argv is pnpm run test:e2e, this attempt's prior exit 0 is pnpm run test:unit, the first post-hoc typecheck exits 0 and test:unit exits 1, the confirmation of test:unit exits 0, execCli runs 4 times, pnpm run typecheck runs once, pnpm run test:e2e runs zero times, and execute returns status completed.
2. AC-02: A second post-hoc run that exits non-zero consumes the attempt and does not run again. Given the same prior exit 0, a first post-hoc stdout POST-HOC, and a second post-hoc stdout CONFIRM. Then CONFIRM is the feedback and the argv is not executed a third time inside that finishAttempt. Cases: AC-02.1: maxSourceEditIterations is 1, execCli runs 3 times, and execute returns status failed, failureReason verification-failed, and attempts 1; AC-02.2: maxSourceEditIterations is 2, attempt 2 completes with no command, its post-hoc exit is non-zero, execCli runs 4 times, and no prompt contains ATTEMPT2-RERUN; AC-02.3: maxSourceEditIterations is 1, verificationCommands are pnpm run typecheck then pnpm run test:unit, the acceptance evidence argv is pnpm run test:e2e, this attempt's prior exit 0 is pnpm run test:unit, the first post-hoc typecheck exits 0 with stdout TYPECHECK-OK and test:unit exits 1, the confirmation of test:unit exits 1 with stdout CONFIRM, execCli runs 4 times, pnpm run typecheck runs once, pnpm run test:e2e runs zero times, the feedback contains CONFIRM and does not contain TYPECHECK-OK, and execute returns status failed and failureReason verification-failed.
3. AC-03: A verification with no prior exit 0 for that argv is not rerun. Given a failing post-hoc command. Then runVerification runs once for that attempt. Cases: AC-03.1: the script is complete only, every execCli throws, and execute returns status failed, failureReason verification-failed, attempts 3, 3 governor calls, and 3 execCli calls; AC-03.2: maxSourceEditIterations is 1, this attempt's only exit 0 used argv `pnpm run test:unit -- src/other.spec.mjs`, the verification argv exits 1, execCli runs 2 times, and execute returns status failed and failureReason verification-failed.
4. AC-04: The retry collaborator and the executor stay inside the navigability budget. Given `execution/verification-retry.ts`, `execution/verification-retry.spec.mjs`, and `execution/minimal-executor.ts` after the change. Then each file is at most 500 lines and at most 20480 bytes, `MINIMAL_MAX_ATTEMPTS` is 3, and `MINIMAL_TOOL_CALL_CAP` is 150.
5. AC-05: The first-pass exec wrapper records the exit captureCommand would and rethrows the same error object. Given a prior exit 0 for argv pnpm run test:unit and an execCli that throws on the post-hoc call. Then the recorded exit uses the integer status rule and the caught object is the thrown object. Cases: AC-05.1: the thrown object has status 4, the recorded exit is 4, the caught object is that same object, the confirmation throw also has status 4, maxSourceEditIterations is 1, execCli runs 3 times, and execute returns status failed and failureReason verification-failed; AC-05.2: the thrown object has no status, the recorded exit is 1, the caught object is that same object, the confirmation returns exit 0, execCli runs 3 times, and execute returns status completed; AC-05.3: the thrown object has status 0, the recorded exit is 0, the caught object is that same object, execCli runs 2 times, and no confirmation run follows.

## Failure defenses

- A first result with `terminal` true, including `page-write-failed`, is returned without a second `runVerification`.
- A preparation failure that executes no command is returned without a second `runVerification`.
- An exit 0 recorded on an earlier attempt does not authorize the next attempt's rerun.
- A second non-zero result does not start a third `runVerification` in that `finishAttempt`.
- A second exit 0 does not skip a failing completion validator.
- The governor call count does not increase for the confirmation run.
- A command that already exited 0 in the first `runVerification` stays unexecuted on the confirmation pass.
- The acceptance evidence command stays unexecuted on the confirmation pass unless it is the failed argv.
- When the failed argv is the acceptance evidence command, the confirmation pass executes that argv once and leaves the earlier commands unexecuted.
- A throw whose status is 0 is recorded as 0 and is not the failed argv.
- A throw with a missing status, or a status that is not an integer, is recorded as 1, and the original error object is rethrown.

## Verification plan

- `execution/verification-retry.spec.mjs` cites `@ac AC-01` with `@case AC-01.1`, `@case AC-01.2`, and `@case AC-01.3` in separate tests, `@ac AC-02` with `@case AC-02.1`, `@case AC-02.2`, and `@case AC-02.3` in separate tests, `@ac AC-03` with `@case AC-03.1` and `@case AC-03.2` in separate tests, `@ac AC-04`, and `@ac AC-05` with `@case AC-05.1`, `@case AC-05.2`, and `@case AC-05.3` in separate tests. Each citation has an assert. AC-04 reads the three authored files and asserts line count, byte length, `MINIMAL_MAX_ATTEMPTS`, and `MINIMAL_TOOL_CALL_CAP`.
- The AC-05 tests call `observeVerificationExec` and assert the recorded exit and that the caught object is the thrown object. The AC-05.2 test also throws an object whose status is not an integer and asserts that recorded exit is 1.
- The existing test titled `@ac AC-05 verification retries stop after two further attempts` keeps its assertions.
- The task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `sameArgv` in `execution/minimal-verification.ts` stays the argv equality check.
- `loopInput` in `testing/minimal-executor-fixtures.ts` keeps the verification argv `['pnpm', 'run', 'test:unit']`.
- A model command stores `parameters.command` and `parameters.args`. Rebuilding `[parameters.command, ...parameters.args]` compares equal, through `sameArgv`, to that verification argv.
- `runVerification` remains the only pager and the only evidence collector for these runs. This spec does not choose a tail length.
- The confirmation `runVerification` receives only the failed argv. It repeats no earlier argv from the same list, and it starts no later argv.
- No ADR is offered.
