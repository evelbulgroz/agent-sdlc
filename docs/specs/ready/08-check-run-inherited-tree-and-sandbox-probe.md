# Intent

Status: drafted 2027-01-02, not started. Remainder of the retired `03-pinned-run-dry-run-and-qualification-probe.md`.

`shell check-run` cannot check a later task before admit. `runCheckRun` takes the named-check runner from its caller, and the CLI exposes no task option: `cli/arguments.ts` allows only `--task-plan-file`, `--implementation-route` and `--json`. The only inherited-tree test (`workflow/pinned-check-run.spec.mjs`, AC-02.1) stubs `runNamedCheck` with a fake tree, so it proves nothing about the production path. A later task whose check fails on the tree it inherits is still found by spending a segment. Separately, nothing probes the real sandbox: the capability entries are exercised only against a stubbed environment seam.

## Goal

`shell check-run --task <id>` runs that task's registered check, in the same runner the live segment uses, on the tree it would inherit from earlier tasks, and an opt-in probe checks the real sandbox. Neither has ledger effect.

## Non-goals

- No change to admission, ledger, policy or caps; never starts Codex, edits the checkout or writes candidate state.
- A pass does not bypass any live gate.
- No change to the existing `check-run` entries, exit codes or output redaction.
- Do not print digests or credentials.

## Owning context

agent-sdlc `cli`, `workflow`, `host`, `execution`.

## Touched surfaces

- cli/arguments.ts, cli/commands/shell-check-run.ts, cli/commands/check-run-live.ts (`--task`, `--probe-sandbox`)
- workflow/pinned-check-run.ts
- cli/README.md
- workflow/pinned-check-run.spec.mjs (and a new spec file if it nears a size ceiling)

## Findings that motivate the spec

- Declared edits name paths, not content (`workflow/pinned-check-run.ts:38`), so no inherited tree can be built from the plan alone. Trace what `inheritedTree` in `workflow/pinned-codex-workflow.ts:159` needs and what a pre-admit run can supply before sizing this.

## Invariants and constraints

- One code path: production pin verifier, hydration and named-check runner; no second implementation.
- If the sandbox unit is missing, the probe reports it as a failed entry and does not run the check outside the sandbox.
- Exit 0 only when every entry is `pass`; any `fail` or `skipped` exits non-zero with per-check causes in the JSON.
- Ledger reservations and segment counts are identical before and after.
- The real bwrap probe runs only with `--probe-sandbox` or an environment flag and is not part of `pnpm run test:unit`.
- Files stay at or under 500 lines and 20,480 bytes.

## Public contract impact

Adds `--task` and `--probe-sandbox` to `shell check-run`, documented in `cli/README.md`. No change to other commands, receipts or artifacts.

## Acceptance criteria

1. AC-01: Inherited-tree check. Given a 2-task plan where task 2's check fails on the tree produced by task 1. Then `check-run --task <task 2>` fails with the task id. Cases: AC-01.1: failure through the production runner, not a stubbed one; AC-01.2: the same check passes on the base tree, proving the earlier edits were applied.
2. AC-02: Unknown or first task. Cases: AC-02.1: an unknown task id fails with a named cause; AC-02.2: task 1 is checked on the base tree.
3. AC-03: Opt-in probe. Cases: AC-03.1: without the flag no real probe runs; AC-03.2: with the flag a missing capability is a failed entry and no check runs outside the sandbox.
4. AC-04: Ledger unchanged. Cases: AC-04.1: segment count and reservations are identical before and after, including a passing `--task` run.

## Failure defenses

- Applying no earlier edits and calling it the inherited tree is not a success.
- A stubbed runner does not prove AC-01.
- Running the check outside the pinned sandbox and reporting it proven is not a success.
- Reserving a segment to run the check is not a success.

## Verification plan

- Task 1: resolve how the inherited tree is built pre-admit, then `--task` and AC-01, AC-02, AC-04.
- Task 2: opt-in probe, README (AC-03).
- Command `pnpm run test:unit`; done bar `pnpm run done`.

## Unresolved questions

- What supplies edit content for earlier tasks before any segment has run? If nothing can, scope `--task` to tasks whose predecessors are already accepted in a run, and say so.

## Assumptions

- The named-check runner and pin verifier can be called without admitting a segment.
