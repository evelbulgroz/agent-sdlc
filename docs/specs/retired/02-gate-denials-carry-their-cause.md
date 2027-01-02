# Intent

Status: retired 2027-01-02 (implemented). This file is no longer a `check-spec` goal.

Live failures were invisible because a gate swallowed its cause. Slice QA caught an `SdlcError` and halted with no visible error (`-18`). `host/command-evidence.ts` has `catch { throw new Error(PINNED_FILE_MODIFIED) }`, dropping the IO error and the path. `review/critic-review.ts` `resolveEffectiveGeneration` swallows a store error and continues, so reserved and requested generations can diverge silently. `execution/isolated-prerequisites.ts` maps a bad timeout, missing bwrap, schema failure and bad trace to the same `sandbox-unavailable` (runs `-9` to `-14`). Diagnostics were added one site at a time (`526f9ec`, `d1bb92e`, `6f6dd83`).

## Goal

Every denial or caught error at these gates persists a structured cause and exposes it where an operator reads status, and a scanner spec prevents new cause-dropping catches.

## Non-goals

- No change to which conditions deny, or to exit codes.
- Do not print secrets or digests in causes; pin hashes are file content hashes and are allowed.
- No whole-file exceptions.

## Owning context

agent-sdlc `workflow`, `host`, `review`, `execution`, `cli`.

## Touched surfaces

- testing/gate-cause-scanner.mjs
- testing/gate-cause.spec.mjs
- testing/gate-cause-exceptions.json
- host/command-evidence.ts
- review/critic-review.ts
- execution/isolated-prerequisites.ts
- workflow/pinned-*.ts (sites the scanner flags, task 2)
- cli/status-projection.ts (read-only use of the existing `lastError` and `blockedReason`)

## Invariants and constraints

- Scanner scope: `workflow/pinned-*.ts` plus `host/command-evidence.ts`, `review/critic-review.ts` and `execution/isolated-prerequisites.ts`. There are already about 31 catch sites under `workflow/pinned-*.ts`.
- A catch passes when it rethrows with the original error as `cause`, or records a diagnostic with a non-empty `code` and a non-empty `cause` field, or matches one exception entry. A `recordDiagnostic` call with an empty payload does not pass.
- An exception names one catch: file, code excerpt, reason. Whole-file exceptions fail the spec. An entry whose excerpt no longer exists fails the spec.
- The denial record carries the same cause that status exposes through `lastError` and `blockedReason`; a diagnostics-table row alone is not enough.
- `PINNED_FILE_MODIFIED` carries the path, the expected pin and the actual pin (or an unreadable-file cause).
- `isolated-prerequisites` returns distinct reasons for: bad timeout, missing bwrap, schema failure, bad trace. The runner's acceptance predicate is unchanged.
- Files stay at or under 500 lines.

## Public contract impact

Adds cause fields to denial records and `lastError` metadata, and new failure reason values for isolated prerequisites. Existing fields are unchanged; consumers switching on `sandbox-unavailable` are updated in the same task.

## Acceptance criteria

1. AC-01: Scanner flags swallows. Cases: AC-01.1: a bare catch is flagged; AC-01.2: a catch that rethrows with `cause` is not; AC-01.3: a catch calling `recordDiagnostic` with an empty payload is flagged; AC-01.4: a whole-file exception is rejected.
2. AC-02: The three known sites are in scope and fixed. Cases: AC-02.1: `host/command-evidence.ts` denial includes path, expected and actual pin; AC-02.2: `resolveEffectiveGeneration` records a diagnostic with the store error and the run id when its store read fails; AC-02.3: each of the four isolated-prerequisite failures yields a distinct reason.
3. AC-03: Cause reaches status. Given a pinned denial. Then the status projection's `lastError` or `blockedReason` contains the code, the path or operation id, and the cause, without opening sqlite. Cases: AC-03.1: pin denial; AC-03.2: critic unavailable for slice QA with the reserved operation id.
4. AC-04: The repository passes the scan. Cases: AC-04.1.
5. AC-05: Exceptions stay honest. Cases: AC-05.1: a stale excerpt fails.

## Failure defenses

- A blanket or file-wide exception is not a success.
- Converting a catch into a debug log is not a success.
- Asserting the diagnostics row while status still hides the cause is not a success.

## Verification plan

- Task 1: scanner, exceptions file, AC-01, AC-04, AC-05 and the three named sites (AC-02).
- Task 2: remaining flagged sites and AC-03.
- Task command `pnpm run test:unit`; done bar per `AGENTS.md`.

## Unresolved questions

_None_

## Assumptions

- The existing diagnostics API can carry code and cause without a schema change.
- No production code outside the listed globs needs a new reason value.
