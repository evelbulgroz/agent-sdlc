# Intent

Status: revised 2027-01-02. Remainder of the retired `03-pinned-run-dry-run-and-qualification-probe.md`.

`shell check-run` cannot check a later task before admit. `runCheckRun` takes the named-check runner from its caller, and `cli/arguments.ts` allows only `--task-plan-file`, `--implementation-route` and `--json`. Declared edits are `{ path, mode }` only (`policy/contracts/implementation-declaration.ts`), so the plan has no patch to apply. `inheritedTree` in `workflow/pinned-codex-workflow.ts` uses `eligibleParentTasks(pinnedClosurePlan(plan), taskId)` and, when that set is non-empty, completed quality revisions (`patchHash`, `parentTreeSha`, `targetTreeSha`) passed to `materializeClosureTree`. A pre-admit plan has none of those revisions. `cli/commands/check-run-live.ts` therefore returns `INHERITED_TREE_NOT_DERIVABLE` when `dependsOn` is non-empty, and `cli/commands/check-run-live.spec.mjs` AC-03.10 locks that skip. The inherited-tree test in `workflow/pinned-check-run.spec.mjs` (`@ac AC-02 @case AC-02.1`) stubs `runNamedCheck` and applies no patch. `shell check-run` also passes `ledger: () => null`, so a hash of that value stays equal even if a segment is reserved. Capability entries stat `/usr/bin/bwrap`. They do not spawn it.

## Goal

`shell check-run --run <id> --task <id>` runs that task's registered check through the `verificationRunner` `cli/commands/check-run-live.ts` already calls, on the tree `inheritedTree` would use for an existing run whose predecessor revisions are completed. `--probe-sandbox` adds one bwrap namespace spawn. Neither admits a segment nor changes the ledger. Omitting `--run` and `--task` keeps today's probe.

## Non-goals

- No change to admission, ledger writes, policy or caps. Never starts Codex, never edits the checkout, and never writes a candidate revision.
- `materializeClosureTree` may use the temporary git index it already creates. That is not a checkout edit.
- A pass does not bypass any live gate.
- Existing check-run entry ids, causes, process exit codes and redaction stay. New flags add only the entries this spec names.
- Omitting `--task` keeps the current all-task pass, including the `dependsOn` skip and its `INHERITED_TREE_NOT_DERIVABLE` cause. AC-03.10 stays as written.
- Do not edit `workflow/pinned-codex-workflow.ts`. Do not call `runPinnedBaseCheck`.
- Do not print digests or credentials. No environment flag gates the probe.

## Owning context

agent-sdlc `cli`, `workflow`, `host`, `execution`.

## Touched surfaces

- `cli/arguments.ts` (allow-list and the `shell check-run` usage line), `cli/commands/shell-check-run.ts`, `cli/commands/check-run-live.ts`, `cli/native-codex.ts` (pass the launcher `stateRoot` through; leave `segmentQuotaUsed` as it is)
- `cli/commands/check-run-live.spec.mjs` (AC-03.10 stays unmodified)
- `workflow/pinned-check-run.spec.mjs` (delete the test that cites `@ac AC-02 @case AC-02.1`)
- `cli/commands/check-run-inherited.spec.mjs` (AC-10 through AC-13)
- `cli/README.md` (the two replacements under Public contract, and no other byte)

`workflow/pinned-check-run.ts` stays as it is unless a type change is required for the ledger snapshot. Entry ids and the hash rule stay.

## Decisions

- Edit content for `--task` comes from the named run's completed predecessor revisions. A task whose parents are not completed revisions is skipped with `INHERITED_TREE_NOT_DERIVABLE` and the check is not called.
- Parents for `--task` are `eligibleParentTasks(pinnedClosurePlan(storedPlan), taskId)`. `dependsOn.length` remains the unflagged skip only.
- An empty parent set uses the stored plan's `baseCommitSha^{tree}`, the same rev-parse as `inheritedTree`. The unflagged path keeps today's `HEAD^{tree}` check.
- The runner is the existing `verificationRunner` behind `runNamedCheck`. The test calls that production function and does not replace it.
- `--probe-sandbox` is the only new spawn. Existing capability entries still run without the flag and still do not spawn.

## Invariants and constraints

- One tree path: `pinnedClosurePlan`, `eligibleParentTasks`, `materializeClosureTree`, then the existing snapshot and `verificationRunner`. No second patch applier.
- `--run` and `--task` are valid only together. Either flag alone throws `INVALID_INPUT` and the process exits 64 before any check entry.
- `--run` is resolved with `resolveRunPaths`. A missing run throws `RUN_NOT_FOUND` and the process exits 64 before any check entry. The command must not create the runs root, the runtime root or a run directory. `resolveRunPaths` creates the runtime root when it is absent, so check-run must not take that branch.
- The stored plan supplies parent closure, `baseCommitSha` and revisions. `quality.getCurrentTaskRevision` supplies `status`, `patchHash`, `parentTreeSha` and `targetTreeSha`. `--task-plan-file` remains the input of the existing plan-readiness entry.
- An unknown task id on a found run is entry `named-check.<taskId>`, status `skipped`, cause `TASK_UNKNOWN`. The report `exitCode` is 1 and the process exit is 2.
- A check that exits non-zero is entry `named-check.<taskId>`, status `fail`, cause `PINNED_CHECK_BASELINE_FAILED`, with today's redacted tail. The process exit is 2.
- Report `exitCode` stays 0 or 1. Process exit stays 0 when every entry is `pass`, and 2 otherwise.
- Without `--probe-sandbox`, no bwrap process is spawned. With the flag, one entry `sandbox.probe` runs `/usr/bin/bwrap` with `--unshare-user`, `--unshare-pid`, `--unshare-net`, `--ro-bind` `/usr` `/usr`, `--symlink` `usr/lib` `/lib`, `--symlink` `usr/lib64` `/lib64`, `--`, `/usr/bin/true`, the same argument list as the probe in `workflow/pinned-linux-runners.spec.mjs`. Exit 0 is `pass`. Any other result is status `fail`, cause `SANDBOX_PROBE_FAILED`. Named checks are then skipped with `SANDBOX_CAPABILITY_MISSING` and the check function is not called.
- The ledger reader is `new ModelUsageLedger({ stateRoot }).readAllEnvelopes()` on the launcher `stateRoot` from `cli/native-codex.ts`. It must not call `ensureStorage`, `withState`, `writeEnvelope` or `resolveDefaultStateRoot()`. The stock binary, which has no launcher root, must not open the default governor root.
- `cli/README.md` is 20,470 bytes. The two replacements below grow that pair by 3 bytes. Change no other byte in that file, and keep it at or under 20,480 bytes.
- Files stay at or under 500 lines and 20,480 bytes.

## Public contract impact

Adds `--run`, `--task` and `--probe-sandbox` to `shell check-run`. `--run` and `--task` are both present or both absent. `--probe-sandbox` is independent. No change to other commands, receipts or artifacts. Process exit stays 0 or 2. `INVALID_INPUT` and `RUN_NOT_FOUND` stay exit 64.

Replace only this sentence in `cli/README.md`:

```text
   - `shell check-run`: zero-segment pre-admit probe (base-tree checks, canary gate). Exit `0` only when all pass, else `2`.
```

with:

```text
   - `shell check-run`: zero-segment probe. Exit `0` or `2`. `--task` needs `--run`.
```

Replace only this command line:

```text
agent-sdlc shell check-run --implementation-route <route-id> --task-plan-file <file> [--json]
```

with:

```text
agent-sdlc shell check-run --implementation-route <route-id> --task-plan-file <file> [--run <id> --task <id>] [--probe-sandbox] [--json]
```

The usage line in `cli/arguments.ts` gains the same `[--run <id> --task <id>] [--probe-sandbox]` brackets. That file is 12,515 bytes and has room.

## Acceptance criteria

1. AC-10: Inherited check uses accepted predecessor patches. Given a stored run whose plan has two tasks and task 2's check fails on the tree materialized from task 1's completed revision. Then `check-run --run <run> --task <task 2>` reports entry `named-check.<task 2>` with status `fail` and cause `PINNED_CHECK_BASELINE_FAILED`, and the process exit is 2. Cases: AC-10.1: the production `runNamedCheck` is called and is not replaced, and the snapshot given to `verificationRunner` contains task 1's patch; AC-10.2: the same argv on the stored plan's `baseCommitSha` tree exits 0; AC-10.3: a parent revision that is not completed, or that lacks `patchHash`, `parentTreeSha` or `targetTreeSha`, skips with `INHERITED_TREE_NOT_DERIVABLE` and does not call the check.
2. AC-11: Task selection. Given a stored run and the check-run command. Then `--task` selects one task from that run's stored plan. Cases: AC-11.1: `--task` without `--run`, or `--run` without `--task`, throws `INVALID_INPUT`, exits 64 and writes no check entries; AC-11.2: a missing run throws `RUN_NOT_FOUND`, exits 64, writes no check entries, and leaves the runs root and runtime root unchanged; AC-11.3: an unknown task id is entry `named-check.<id>` with status `skipped` and cause `TASK_UNKNOWN`, and the process exit is 2; AC-11.4: a task with an empty `eligibleParentTasks` set is checked on the stored plan's `baseCommitSha` tree; AC-11.5: omitting `--task` still skips a task with a non-empty `dependsOn` list with `INHERITED_TREE_NOT_DERIVABLE`, and the AC-03.10 test stays as written.
3. AC-12: Opt-in sandbox spawn. Given `shell check-run`. Then `--probe-sandbox` is the only path that starts a bwrap namespace process, and a failed spawn does not run the named check on the host. Cases: AC-12.1: without the flag the existing capability entries still run and no bwrap process is spawned; AC-12.2: a missing binary or a failed spawn is entry `sandbox.probe` with status `fail` and cause `SANDBOX_PROBE_FAILED`, and the named check is skipped with `SANDBOX_CAPABILITY_MISSING` without being called; AC-12.3: the real argument list above passes when that spawn exits 0, and the test skips with `Bubblewrap user, PID and network namespaces unavailable` when it does not.
4. AC-13: Ledger unchanged. Given a launcher state root whose `ModelUsageLedger` already has one implementation segment and one reservation. Then a passing `--run --task` check leaves that ledger unchanged. Cases: AC-13.1: `readAllEnvelopes()` is deep-equal before and after, including `reservations` and the segments `segmentQuotaUsed` counts (`usage.kind` other than `proven-no-execution`); AC-13.2: the reader is that method on the injected launcher root, and a reader that always returns null does not satisfy the case.

## Failure defenses

- Calling the base tree the inherited tree when a predecessor patch exists is not a success.
- Replacing `runNamedCheck`, or keeping the `@ac AC-02` stub as the proof, is not a success.
- Using `dependsOn.length` as the parent set on the `--task` path is not a success.
- Running the named check on the host after a failed probe is not a success.
- Reserving a segment, calling `withState`, or hashing a null ledger is not a success.
- Creating a run directory, or growing `cli/README.md` past 20,480 bytes, is not a success.

## Verification plan

- Task 1: `--run` and `--task`, delete the AC-02 stub, AC-10, AC-11 and AC-13.
- Task 2: `--probe-sandbox` and the two README replacements, AC-12.
- Command `pnpm run test:unit`. Done bar `pnpm run done`.
- AC-12.3 skips visibly when the bwrap probe is unavailable, so the suite still passes on that machine. AC-12.1 and AC-12.2 still run there.

## Unresolved questions

_None_

## Assumptions

- The existing `verificationRunner`, pin verifier and hydration can be called without admitting a segment.
- `materializeClosureTree` can read the run's git objects without writing a candidate revision.
- The native launcher can pass its existing `stateRoot` into `shell check-run` without a new configuration file.
