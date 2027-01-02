# Intent

Status: retired 2027-01-02 (implemented). This file is no longer a `check-spec` goal.

Several live failures were one stage producing a value that a later stage rejected or could not reconcile: `clampPreparationTimeout` (`execution/host-command-environment.ts`) returns `current` unchanged when there is no remaining-time callback, and `Math.min(current, Math.floor(left))` stays fractional when `current` is fractional and smaller than the time left, so `runIsolatedPrerequisite` rejects it as `sandbox-unavailable` (runs `-9` to `-14`); the QA checkpoint reserved operation id `…:g0` while `CriticReviewAdapter` requested `…:g1` (`-18` to `-20`, fixed in `526f9ec`); and final coverage was proven from the last closure's receipts only (`-21`, fixed in `a465ea4`). Unit specs test each side with values chosen by its own author.

## Goal

Seam contract tests feed a producer's full output range into the real consumer and assert acceptance, plus call-site scans that fail when a new caller bypasses the producer. This spec may fix producers that the contracts prove wrong; it must not change a consumer's rejection predicate.

## Non-goals

- Do not change the rejection predicate of `runIsolatedPrerequisite`, the pinned QA guard, or `checkFinalObligationEvidence`.
- No new property-testing dependency; table-driven cases in `node:test`.
- No live run. Pin-path message text belongs to spec 02, not here.

## Owning context

agent-sdlc `execution`, `review`, `workflow`, `host`, `testing`.

## Touched surfaces

- execution/host-command-environment.ts (producer fix for AC-01)
- testing/stage-contracts.spec.mjs
- testing/stage-contracts-callsites.spec.mjs
- testing/stage-contracts-registry.mjs

## Invariants and constraints

- A seam is registered as `{name, producer, consumer, inputs}`. Consumers are the production validators, never copies.
- `clampPreparationTimeout` returns `null` or a safe integer for every input, including fractional `current`, with and without `remainingMs`.
- Files stay at or under 500 lines.

## Public contract impact

None beyond the producer now emitting integers where it previously could emit fractions.

## Acceptance criteria

1. AC-01: Timeout seam. Every value `clampPreparationTimeout` emits is accepted by `runIsolatedPrerequisite` without `sandbox-unavailable` caused by the timeout. Cases: AC-01.1: fractional `current` without `remainingMs`; AC-01.2: fractional `current` smaller than the remaining time; AC-01.3: remaining time below the floor; AC-01.4: `current` 900000.7. This is red on current code until the producer is fixed in the same task.
2. AC-02: QA id seam, boundary. Given one earlier QA review, including one whose attempt key is a different slice. Then the id reserved by the checkpoint equals the id on the raw request reaching the adapter's governed execute stub. Cases: AC-02.1: one earlier review of another slice; AC-02.2: three earlier reviews; AC-02.3: the live window: compute the reservation, append a QA review or a failed QA operation under the run's `:critic:qa:` prefix, then build the adapter request; the requested id still equals the reserved id.
3. AC-03: Receipt-partition seam. Given five accepted slice closures whose receipts are partitioned by slice, each discharging only its own acceptance criteria. Then `candidateReceiptHashes` returns the union and `checkFinalObligationEvidence` reports no failure. A mutation that reads only the last closure's `receiptHashes` must produce `OBLIGATION_NOT_DISCHARGED`. Cases: AC-03.1: union passes; AC-03.2: last-closure-only mutation is detected by a test helper that calls the checker with that subset; AC-03.3: a non-accepted or foreign-plan closure contributes nothing.
4. AC-04: Evidence report seam. Given an empty pre-created report file, and separately a request whose `operationId` differs from the invocation. Then `validateEvidenceReportForRequest` fails and the cause contains the operation id. Cases: AC-04.1: empty report; AC-04.2: operation id mismatch.
5. AC-05: Pin seam. `verifyPins` accepts an unchanged file and denies a changed one with `PINNED_FILE_MODIFIED`. Cases: AC-05.1; AC-05.2. Message content is asserted in spec 02.
6. AC-06: Call-site binding. A scan of production sources fails when a call of `runIsolatedPrerequisite` passes a timeout that is not the return value of `clampPreparationTimeout`, and when a QA reservation builds an operation id without `resolveEffectiveGeneration`. Cases: AC-06.1: the real tree passes; AC-06.2: a fixture caller that hand-builds a timeout is flagged; AC-06.3: a fixture reservation without `resolveEffectiveGeneration` is flagged.
7. AC-07: Registry completeness. Each registered seam names an existing producer and consumer export. Cases: AC-07.1: a missing export fails.

## Failure defenses

- Re-implementing a validator in the test is not a success.
- Limiting inputs to what the producer emits today is not a success.
- Calling `resolveEffectiveGeneration` twice in the test instead of proving the checkpoint uses it is not a success; the assertion is on the stored intent and the raw request.
- Skipping AC-01 because it is red is not a success.

## Verification plan

- Task 1 (producer fix and AC-01). Task 2 (AC-02 to AC-05, AC-07). Task 3 (AC-06).
- Task command `pnpm run test:unit`; done bar per `AGENTS.md`.
- AC-02 and AC-03 are proven by reverting the fix in a scratch worktree, not by committing a revert.

## Unresolved questions

_None_

## Assumptions

- `clampPreparationTimeout`, `candidateReceiptHashes`, `verifyPins` and `validateEvidenceReportForRequest` can be imported from test support.
- The adapter's governed execute can be stubbed while the real ledger stays in use.
