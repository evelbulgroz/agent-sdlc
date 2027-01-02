# Intent

Status: partially implemented 2027-01-02 (`shell check-run`: pins, digests, hydration, capability probes, base-tree named check). Open: AC-02, the inherited-tree check for later tasks, because declared edits carry no content to build that tree.

Admit consumes an instance segment before the pinned named check runs, so a failing baseline (`PINNED_CHECK_BASELINE_FAILED`), stale envelope pins (run `-17`, `PINNED_FILE_MODIFIED`), a missing sandbox capability, or a later task whose check fails on the tree it inherits ends a run with no repair. Operators learn these by spending segments.

## Goal

`shell check-run` performs every check that can run before admit, with no ledger effect, and a separate probe reports sandbox capability. Each result is one of `pass`, `fail` or `skipped`, with a cause.

## Non-goals

- No change to admission, ledger, policy or caps.
- Never starts Codex, never edits the checkout, never writes candidate state.
- A pass does not bypass any live gate.
- Do not print digests or credentials.

## Owning context

agent-sdlc `cli`, `workflow`, `host`, `execution`.

## Touched surfaces

- cli/commands (`shell check-run`)
- workflow/pinned-check-run.ts
- cli/pinned-environment-probe.ts
- cli/README.md
- cli/pinned-check-run.spec.mjs

## Invariants and constraints

- One command: `shell check-run`, with an optional task id. It calls the production pin verifier, digest comparison, hydration and named-check runner; no second implementation.
- With a task id, it applies the plan's declared edits for earlier tasks and runs that task's registered check in the same runner the live segment uses, so a later slice's inherited-tree failure is found before admit.
- If the runner needs the systemd unit and it is missing, the probe reports the missing capability as a failed entry and does not run the check outside the sandbox.
- Exit 0 only when every entry is `pass`. Any `fail` or `skipped` entry exits with one non-zero code; per-check causes stay in the JSON.
- Ledger reservations and segment counts are identical before and after, in every case including the passing fixture.
- Output tails are length-capped and redacted; no digests or credentials.
- The real bwrap probe is opt-in (`--probe-sandbox` or an environment flag) and is not part of `pnpm run test:unit`; unit specs stub the environment seam.
- Files stay at or under 500 lines.

## Public contract impact

Adds the `shell check-run` subcommand, documented in `cli/README.md`. No change to existing commands, receipts or artifacts.

## Acceptance criteria

1. AC-01: Baseline failure named. Given a fixture whose named check exits non-zero on the base tree. Then the output has a failing entry with cause `PINNED_CHECK_BASELINE_FAILED` and a capped tail. Cases: AC-01.1: entry and cause; AC-01.2: ledger segment count and reservations unchanged.
2. AC-02: Inherited-tree check. Given a 2-task plan where task 2's check fails on the tree produced by task 1's declared edits. Then `check-run --task <task 2>` fails with the task id. Cases: AC-02.1: failure; AC-02.2: the same check passes on the base tree without earlier edits applied, proving the edits were applied.
3. AC-03: Stale pins. Given an envelope pin that differs from the checkout. Then the entry names the file path. Cases: AC-03.1.
4. AC-04: Digest disagreement. Cases: AC-04.1: failure names policy drift; AC-04.2: output contains no digest substring.
5. AC-05: Capability probe (stubbed seam). Cases: AC-05.1: bwrap missing; AC-05.2: strace missing; AC-05.3: systemd delegation missing, with no check run outside the sandbox; AC-05.4: corepack home missing; AC-05.5: registry auth missing; AC-05.6: fractional timeout in host config.
6. AC-06: Plan readiness and hydration. Cases: AC-06.1: plan readiness failure is reported; AC-06.2: host hydration failure is reported.
7. AC-07: Good fixture. Given the fixture host of `testing/pinned-check-baseline-support.mjs`. Then every entry is `pass`, exit is 0, and the ledger is unchanged. Cases: AC-07.1.
8. AC-08: Skips are not passes. Cases: AC-08.1: a skipped entry exits non-zero and carries a reason.

## Failure defenses

- Running the named check outside the pinned sandbox and reporting it proven is not a success.
- Reserving a segment to run the check is not a success.
- Applying no earlier edits for a later task and calling it the inherited tree is not a success.

## Verification plan

- Task 1: command, pins, digests, baseline, ledger invariance (AC-01, AC-03, AC-04, AC-07, AC-08).
- Task 2: inherited-tree check, plan readiness, hydration (AC-02, AC-06).
- Task 3: capability probe and docs (AC-05).
- Task command `pnpm run test:unit`; done bar per `AGENTS.md`. Manual end-to-end after landing: run `check-run` against fitness-app spec 01 (not an acceptance criterion).

## Unresolved questions

_None_

## Assumptions

- The named-check runner, pin verifier and hydration can be called without admitting a segment.
- Declared task edits can be applied to a scratch tree without a Codex segment.
