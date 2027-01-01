# Intent

## Goal

When an accepted slice opens a quality card for a jscpd failure, the finding's `targetPaths` are the two files of each clone in the rescan report that touches a caller path. Clones that already existed before the slice are not told apart from new ones; the rescan is bounded to the caller directories and the caller files' parent directories. `correctionOwners` then binds the tasks that authored those files. A missing, unreadable, or malformed report, a failed rescan, or a clone that touches no caller path leaves the caller `targetPaths` in place.

## Non-goals

- Do not change `correctionOwners`, `affectedCorrectionTasks`, the reply schema, or which strings count as an authored-path match.
- Do not parse a truncated `clone` line into a path.
- Do not change the fitness-app printer, `tools/quality/jscpd.json`, the quality baseline, or `jscpd:ignore`.
- Do not rescan a `quality_failure` whose output does not contain `[jscpd]`.
- Do not scan the whole repository. Do not open or close the card.
- Do not distinguish new clones from existing ones; no baseline comparison is added.

## Owning context

workflow

## Touched surfaces

- workflow/accepted-slice-quality-block.ts
- workflow/clone-pair-paths.ts
- workflow/clone-pair-paths.spec.mjs

## Invariants and constraints

- `workflow/clone-pair-paths.ts` exports `selectClonePairPaths(callerPaths, duplicates)`. A duplicate is kept when `firstFile.name` or `secondFile.name`, normalized, is an exact member of `callerPaths`. Normalization resolves the name against the worktree, converts to POSIX separators, and returns a worktree-relative path; a name that is not a string, or that resolves outside the worktree, makes that duplicate unusable and it is skipped. The result is the sorted unique set of both files from kept duplicates, ordered by default JavaScript string comparison (UTF-16 code units, not locale). A directory member of `callerPaths` selects nothing by itself. An empty result returns null.
- `blockAcceptedSliceQualityFailure` runs the rescan only when it is about to open the card and `sanitizedOutput` contains `[jscpd]`. The command is `pnpm exec jscpd --config tools/quality/jscpd.json --output <dir> -- <paths>`, where `<paths>` are the existing directories among the caller paths and the parent directory of each caller path that is a file. `tools/quality/jscpd.json` is a host file resolved relative to the worktree; this package does not ship it, and a missing config surfaces as a non-0/1 exit and keeps the caller paths. The command is spawned as an argument array, never through a shell. A caller path that is absolute, contains a `..` segment, or resolves outside the worktree is excluded from `<paths>`; if none remain, no rescan runs. `<dir>` is a fresh temporary directory outside the worktree and is removed after the report is read, whatever the outcome. The spawn sets a timeout and a `maxBuffer`. The worktree is `integrationWorktreePath` or `worktreePath`. The spawn uses `runtime.execCli`.
- Exit 0 or 1 with a `<dir>/jscpd-report.json` that parses as JSON with a `duplicates` array is a usable report. A throw, any other exit, a missing report, an unparsable report, a report without a `duplicates` array, or `selectClonePairPaths` returning null keeps the packet `targetPaths`.
- The packet passed as the only finding is the same packet with `targetPaths` replaced by that set. No other packet field changes.
- `workflow/preflight-gate.ts` is not edited. The tests titled `@ac AC-02 @case AC-02.1` and `@ac AC-02 @case AC-02.2` in `workflow/accepted-slice-quality-owners.spec.mjs` keep their assertions, because their stdout is `[jscpd] clone src/create.ts:1-8` and their exec stub writes no report.
- No visible control is added.

## Public contract impact

The quality card for an accepted-slice jscpd failure carries the clone files as its finding `targetPaths` when the rescan report yields a pair. The approve-correction reply is unchanged. `editPaths` in that reply still have to sit inside the owner task's authored paths.

## Acceptance criteria

1. AC-01: A rescan pair replaces the finding paths. Given an accepted slice whose caller `targetPaths` are `services/billing`, `services/billing/src/create.ts`, and `services/billing/src/other.ts`, and a report duplicate of `services/billing/src/create.ts` with `services/billing/src/summary.ts`. Then the finding `targetPaths` are those two files in sorted order, and the bound tasks are their authors. Cases: AC-01.1: `targetPaths` deep-equal `services/billing/src/create.ts` then `services/billing/src/summary.ts`, and `affectedTaskIds` are `early-task` and `late-task`; AC-01.2: `bystander-task` is absent from `affectedTaskIds`.
2. AC-02: A rescan that finds no caller pair leaves the caller paths. Given the same caller paths. Then the finding `targetPaths` stay the caller list. Cases: AC-02.1: a report whose only duplicate is `services/billing/src/get.ts` with `services/billing/src/put.ts` leaves the caller list; AC-02.2: a thrown jscpd command leaves the caller list; AC-02.3: stdout `[jscpd] clone services/billing/src/create.ts:21 ~ services/billing/src/crea` with no report leaves the caller list; AC-02.4: a report that is not valid JSON leaves the caller list; AC-02.5: a jscpd exit code other than 0 or 1 leaves the caller list, even if a report was written; AC-02.6: a report whose only duplicate has both files under the directory `services/billing` but neither an exact caller file leaves the caller list.
3. AC-03: The rescan runs only for jscpd output and only with safe paths. Given an accepted slice with caller `targetPaths` and a `quality_failure` whose output is or is not from jscpd, and reports or caller paths that point outside the worktree. Then jscpd is spawned only for `[jscpd]` output with contained paths, and only contained report files are selected. Cases: AC-03.1: a `quality_failure` whose `sanitizedOutput` has no `[jscpd]` never calls `runtime.execCli` for jscpd and keeps the caller list; AC-03.2: a report duplicate whose file is an absolute path inside the worktree is normalized and selected; AC-03.3: a report duplicate whose file resolves outside the worktree is skipped; AC-03.4: a caller path containing `..` is not passed to jscpd, and the spawn receives an argument array with the paths after `--`.

## Failure defenses

- A directory caller path does not pull in a clone whose files are only under that directory.
- A cut printed line does not become a path.
- A malformed report, a non-0/1 exit, or a duplicate whose names resolve outside the worktree never yields a path.
- Caller paths with `..`, absolute paths, or a leading `-` never reach jscpd as options.
- The temporary report directory is removed after the rescan.
- `affectedCorrectionTasks` still adds a task that depends on a selected author. This proof's `late-task` is selected because it authors `summary.ts`.
- A `quality_failure` whose output has no `[jscpd]` does not spawn jscpd.
- The rescan writes its report under the output directory it passes, and does not write the quality baseline.

## Verification plan

- `workflow/clone-pair-paths.spec.mjs` proves each case through `executePreflightForSnapshot` with an exec stub that writes `jscpd-report.json` for AC-01, AC-02.1, AC-02.6, and AC-03.2/3.3; throws for AC-02.2; writes nothing for AC-02.3; writes invalid JSON for AC-02.4; exits 2 with a report for AC-02.5; and is never called for AC-03.1. AC-03.4 asserts the recorded spawn arguments. Each title contains `@ac AC-NN` and one `@case AC-NN.N`.
- The task command is `pnpm run test:unit`.
- This host declares no productEvidence, so this goal has no obligations file.

## Unresolved questions

_None_

## Assumptions

- Earlier spec: docs/specs/retired/accepted-slice-quality-failure-opens-correction.md.
- The fitness-app printer still slices the displayed clone message at 120 characters, and `quality:changed` deletes the report directory before the process exits. The rescan is how the engine recovers the second file.
- `workflow/preflight-gate.ts` stays unedited, and the touched files stay within the navigability ceilings.
