# Intent

## Goal

When canonical preflight fails with failure-packet classification `quality_failure` and the bound checkpoint is an accepted slice, the run opens a `quality_review` card. `blockQualityCheckpoint` receives that packet, so the existing owner rule can name the tasks that authored the packet's `targetPaths`. A preflight failure with any other classification keeps today's accepted-slice halt.

## Non-goals

- Do not change `correctionOwners`, `workflow/quality-interrupt.ts`, or which `targetPaths` strings count as owners.
- Do not parse a jscpd message, and do not change the fitness-app quality printer or a quality baseline.
- Do not change `offerPreflightRepair`, the single-task preflight repair card, or `cli/correction-reply.ts`.
- Do not change a checkpoint whose kind is `final`.
- Do not open this card for a packet whose classification is not `quality_failure`.
- Do not raise a review budget or a feasibility ceiling.

## Owning context

workflow

## Touched surfaces

- workflow/preflight-gate.ts (call site only)
- workflow/accepted-slice-quality-block.ts (new; holds the bind and block)
- testing/accepted-slice-preflight-fixture.mjs (new; builds the accepted-slice `VERIFYING_PREFLIGHT` snapshot, frozen task plan, closure, and binding, modelled on the setup inside `@case AC-03.6`)
- workflow/accepted-slice-quality-block.spec.mjs (new; AC-01 and AC-03 tests)
- workflow/accepted-slice-quality-owners.spec.mjs (new; AC-02 tests, built on `taskQualityFixture` and the four-task plan shape in `workflow/quality-preflight-owners.spec.mjs`)

## Invariants and constraints

- The new bind lives in `workflow/accepted-slice-quality-block.ts`, exported as `blockAcceptedSliceQualityFailure(runtime, snapshot, verifierResult)`, which returns a blocked snapshot or null. `preflight-gate.ts` adds only its import and a call that returns the snapshot when non-null.
- In `executePreflightForSnapshot` the call sits after the existing `candidateVerification` and `repairable === false` branches and before `offerPreflightRepair`. A `quality_failure` packet on those two branches keeps today's halt, and the new card takes precedence over the single-task repair card.
- The new bind runs only after `qualityContextForCallerFailure` returns null, and only when `failurePacket.classification` is `quality_failure` and `qualityCheckpointKind` is `slice`.
- That bind calls `resolveCheckpointQualityContext` with `allowAccepted` true. It calls `blockQualityCheckpoint` only when the resolved closure status is `accepted`.
- A `POLICY_VIOLATION` from that bind is ignored, and the existing repair or retired path continues. Any other thrown error propagates.
- The `blockQualityCheckpoint` call uses status `PREFLIGHT_FAILED`, reason `Canonical final preflight failed for the bound quality candidate`, the failure packet as its only finding, and an integration failure whose `haltPath` is `QUALITY_CHECKPOINT_PREFLIGHT`.
- `executePreflightForSnapshot` still passes `auth.allowedPathPrefixes` as the verifier `targetPaths`. Those prefixes are the packet `targetPaths` the owner rule reads.
- The existing test titled `@ac AC-03 @case AC-03.6 accepted slice checkpoint surfaces preflight FAIL` keeps its assertion. `createMockExecCli` FAIL stdout classifies as `test_failure` because it contains `FAIL` and does not match `jscpd`, `quality`, `eslint`, `biome`, `prettier`, or `semgrep`.
- No visible control is added.

- Navigability: `preflight-gate.ts` is 496 lines and 18,666 bytes, so it may grow by at most 4 lines and must end at or under 500 lines and 20,480 bytes. `workflow/preflight-gate.spec.mjs` is 20,366 bytes and is not edited; new tests go in the two new spec files, and each new file staying within 500 lines and 20,480 bytes. The new fixture must not import any `workflow/nodes/*` file, and must pass `testing/type-escape.spec.mjs` and `testing/host-neutrality.spec.mjs` (no `as unknown as`, non-null assertions, or prior-host literals).

## Public contract impact

An accepted slice whose canonical preflight packet is classified `quality_failure` stops at `QUALITY_REVIEW_BLOCKED` with continuation `approve-correction`. The approve-correction reply document is unchanged. Every other accepted-slice preflight failure, and a `quality_failure` that takes the `candidateVerification` or `repairable === false` branch, keeps its current halt; when no repair card is built that halt is `AUTONOMOUS_REPAIR_RETIRED`.

## Acceptance criteria

1. AC-01: An accepted slice opens a correction card only for a quality failure. Given `executePreflightForSnapshot` on a `VERIFYING_PREFLIGHT` snapshot whose checkpoint kind is `slice`, whose closure status is `accepted`, and whose binding matches that closure. Then a `quality_failure` packet blocks for quality review, and a packet that is not `quality_failure` keeps the retired halt. Cases: AC-01.1: stdout containing `[jscpd] clone src/create.ts:1-8` blocks with `QUALITY_REVIEW_BLOCKED`, halt path `QUALITY_CHECKPOINT_PREFLIGHT`, continuation `approve-correction`, and allowed actions `approve-correction` only; AC-01.2: `createMockExecCli` FAIL stdout stays `ESCALATED` with `AUTONOMOUS_REPAIR_RETIRED` and no pending interrupt; AC-01.3: the same jscpd stdout with a `qualityCheckpointBindingHash` that matches no closure stays `ESCALATED` with `AUTONOMOUS_REPAIR_RETIRED` and no pending interrupt.
2. AC-02: The opened card binds the earlier author named by the packet paths. Given the accepted `late` slice, `early-task` authoring `services/billing/src/create.ts`, `late-task` authoring `services/billing/src/summary.ts`, `bystander-task` authoring `services/billing/src/other.ts`, each selected at execution revision 0, and `allowedPathPrefixes` copied into the packet. Then the blocked snapshot's pending quality-review interrupt lists affected tasks per the existing owner rule and records revision 0. `allowedPathPrefixes` reach the packet through `executePreflightForSnapshot`, which passes them as verifier `targetPaths`. Cases: AC-02.1: prefixes `services/billing/src/create.ts` and `services/billing/src/summary.ts` include `early-task` and `late-task`, omit `bystander-task`, and record revision 0 for each included task; AC-02.2: prefix `services/billing/src` includes `late-task` and omits `early-task` and `bystander-task`.

3. AC-03: The bind skips cases it does not own. Given the AC-01 setup with jscpd stdout. Cases: AC-03.1: a `final` checkpoint kind never reaches the `allowAccepted` bind, so the existing final-checkpoint behavior is unchanged; AC-03.2: a `reviewing` slice is blocked once by the first bind and the new bind does not run. A `quality_failure` packet on the `candidateVerification` branch cannot be produced through the public verifier, so that ordering is structural and is guarded by the existing `workflow/candidate-preflight.spec.mjs` still passing.

## Failure defenses

- A final checkpoint is not passed to the `allowAccepted` bind (AC-03.1).
- A reviewing slice still uses the first bind and is not blocked a second time (AC-03.2).
- A `quality_failure` on the `candidateVerification` or `repairable === false` branch keeps its current halt because the call sits after those branches.
- `POLICY_VIOLATION` on a mismatched binding opens no card and leaves no pending interrupt.
- The `createMockExecCli` FAIL line still ends at `AUTONOMOUS_REPAIR_RETIRED` for an accepted slice.
- A directory prefix `services/billing/src` still does not select `early-task`.
- `bystander-task` stays out when it authors none of the packet paths and depends on no affected task.

## Verification plan

- `workflow/accepted-slice-quality-block.spec.mjs` proves AC-01 and AC-03, and `workflow/accepted-slice-quality-owners.spec.mjs` proves AC-02, each through `executePreflightForSnapshot`, and must confirm the classifier, not the mock, yields `quality_failure` for the jscpd stdout. The existing `preflight-gate.spec.mjs` is unchanged and must still pass. Shared setup comes from `testing/accepted-slice-preflight-fixture.mjs`; the existing `preflight-gate.spec.mjs` is not edited or refactored to use it. The fixture's binding and closure parameters let a case vary the checkpoint kind, closure status, and `qualityCheckpointBindingHash`. Each new test title contains `@ac AC-NN` and one `@case AC-NN.N`.
- The task command is `pnpm run test:unit`.
- This host declares no productEvidence, so this goal has no obligations file.

## Unresolved questions

_None_

## Assumptions

- `correctionOwners` already selects earlier tasks from a pathless `quality_failure` `targetPaths` list. That rule stays in `workflow/quality-interrupt.ts`.
- `workflow/preflight-gate.ts` has 496 lines, so the bind logic is extracted to a new module to keep it at or under 500 lines; the growth budget above is checked by the repository's navigability test.
