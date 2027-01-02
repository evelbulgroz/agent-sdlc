# Intent

Status: retired 2027-01-02 (implemented; final-review-packing replay in `dacfd51`). This file is no longer a `check-spec` goal.

Confirming the `-21` bug required reading that run's sqlite by hand. The run directory is pruned after 7 days, and the state that broke a later stage disappears with it.

## Goal

An exporter writes a sanitised, allowlisted fixture from a failed run, and replay helpers re-run later stages against it. The `-21` fixture is captured in the same change that adds the exporter, before the prune.

## Non-goals

- Not a replacement for the scripted harness (spec 05); replay reuses recorded state.
- No capture of prompts, candidate contents or `security-config`.
- No runtime store schema change.

## Owning context

agent-sdlc `persistence`, `cli`, `testing`.

## Touched surfaces

- cli/run-fixture-export.ts
- cli/commands (`run export-fixture`)
- testing/replay-run-fixture.mjs
- testing/replay-fixtures/frozen-run-21.json and its stdout hash file
- testing/replay-final-coverage.spec.mjs
- cli/README.md

## Invariants and constraints

- Kept fields (allowlist): receipt hash, obligation id, criterion id, closure status, `approvedSpecHash`, `taskPlanHash`, and the draft's acceptance-criteria text. Dropped: policy digest, runtime digest, absolute paths, hostnames, and any credential-shaped value not in that list. Unknown fields are dropped, not copied.
- Replay fails when a required field is missing.
- The export fails when the fixture would exceed 200 KB.
- The exporter's stdout hash is committed next to the fixture. Unit runs check shape and replay against the frozen file. Re-export equality runs only when the source run directory still exists.
- Replay calls the production `checkFinalObligationEvidence`, `evaluatePinnedPreflightCoverage`, `candidateReceiptHashes` and final review packing.
- Files stay at or under 500 lines.

## Public contract impact

Adds the `run export-fixture` command, documented in `cli/README.md`. No change to existing records.

## Acceptance criteria

1. AC-01: Export is sanitised. Given records containing an absolute path, a credential-shaped string and a policy digest. Then none appear. Cases: AC-01.1: path; AC-01.2: token; AC-01.3: digest; AC-01.4: an unknown field is dropped.
2. AC-02: Size and completeness. Cases: AC-02.1: an oversized fixture fails export; AC-02.2: a fixture missing a required field fails replay.
3. AC-03: Replay of `-21`. Cases: AC-03.1: `checkFinalObligationEvidence` with only the last closure's receipts reports `OBLIGATION_NOT_DISCHARGED` for the AC-01 to AC-04 obligations; AC-03.2: `evaluatePinnedPreflightCoverage` with the aggregated receipts passes; AC-03.3: final review packing against the kept draft and obligation index succeeds.
4. AC-04: Frozen file integrity. Cases: AC-04.1: the committed stdout hash matches the fixture; AC-04.2: re-export equality when the run directory exists, skipped with a stated reason when it does not.

## Failure defenses

- A denylist sanitizer is not a success.
- A hand-edited `-21` fixture is not a success; it must come from the exporter.
- Replay through a copy of the production logic is not a success.

## Verification plan

- Task 1: exporter, CLI, AC-01, AC-02. Task 2: capture `-21`, freeze, replay, AC-03, AC-04.
- Operator prerequisite: a raw copy of the `-21` run directory is preserved at `/home/ulrik/.local/share/fitness-codex-canary/frozen/`; the task reads from it.
- Task command `pnpm run test:unit`; done bar per `AGENTS.md`.

## Unresolved questions

_None_

## Assumptions

- Closures, receipts and obligation records are readable through the existing store API.
- The draft and obligation index needed for packing are in the run's artifacts.
