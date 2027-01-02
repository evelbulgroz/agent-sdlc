# Intent

Status: drafted 2027-01-02, not started.

Every zero-cost graph test drives one task, or a two-slice plan that stops at `EXECUTING_IMPLEMENTATION`. Nothing drives a multi-task pinned run through the real `resume` handoffs to `READY_FOR_GIT_APPROVAL`. A live five-task run is the first place that path runs, and each failed attempt spends instance segments (7 of 32 remain). This spec adds a deterministic driver so handoff defects surface in `pnpm run test:unit`.

## Goal

A scripted two-task pinned plan runs through the real `SdlcWorkflowRuntime` graph and the real `resume` command, one hop at a time, from admit to `READY_FOR_GIT_APPROVAL`, with no live model and no ledger spend.

## Non-goals

- No change to engine behaviour, admission, ledger, policy or caps.
- No live Codex, no real sandbox.
- No plans with more than two tasks, and no `shell watch` loop (covered by the existing single-task shell mode).
- No change to `workflow/pinned-multi-task-preflight.spec.mjs` assertions.

## Owning context

agent-sdlc `testing`, `workflow`, `cli`.

## Touched surfaces

- testing (a new driver module and a per-task fake segment; `testing/pinned-codex-workflow-fixture.mjs` stays near its size limit, so it gains at most a few lines)
- workflow/pinned-multi-task-resume.spec.mjs (new)

## Findings that motivate the spec

- In the two-slice graph test, one `startExternalTransition` completes both segments and stops at `EXECUTING_IMPLEMENTATION`. Repeating the call does not advance the run.
- `runCli(['resume', ...])` on that fixture fails with `STORE_RECONCILIATION_FAILED: Referenced artifact aaaa… is missing`. Reconciliation sees state whose `goalArtifact`, `capabilitySetHash`, `evaluatorSetHash`, `promptPolicyHash`, `roleHash` and `workflowHash` are the synthetic `'a'.repeat(64)`. `runs.goalArtifact` and the model operations in the same store hold real hashes, so the synthetic state looks like fixture seeding. Confirm this first; if the engine is at fault, fix it as its own defect.
- The existing `resume` fixture modes only assert failure cases.

## Invariants and constraints

- The driver calls production `resume`; no second implementation of handoff logic.
- Fixture seeding must write real artifacts to the ledger, so reconciliation passes without weakening `store-integrity`.
- Files stay at or under 500 lines and 20,480 bytes. The driver is a new module.
- Production scripts are `.ts`; specs are `.mjs`.
- No host names in engine files.

## Public contract impact

None. Test-only.

## Acceptance criteria

1. AC-01: Fixture reconciles. Given the seeded two-task run before any hop. Then `resume` reconciles without `STORE_RECONCILIATION_FAILED`. Cases: AC-01.1: goal, capability, evaluator, prompt-policy, role and workflow hashes resolve in the ledger.
2. AC-02: Full handoff path. Given a two-task plan with a scripted segment per task. Then repeated `resume` hops reach `READY_FOR_GIT_APPROVAL` in at most 8 hops. Cases: AC-02.1: final state; AC-02.2: task statuses `completed`, `completed`; AC-02.3: exactly 2 segments launched and 2 registrations.
3. AC-03: Inherited tree. Cases: AC-03.1: task 2's parent tree is task 1's target tree; AC-03.2: task 2's candidate contains task 1's edits.
4. AC-04: No leaked state. Cases: AC-04.1: no open segment lease at the end; AC-04.2: reservations are consumed, none `reserved`; AC-04.3: the per-run segment counter is not reset across hops.
5. AC-05: Mutation sensitivity. Cases: AC-05.1: a fixture variant whose second segment reports a stale candidate revision stops with a named cause, not `READY_FOR_GIT_APPROVAL`; AC-05.2: a variant that leaves the first lease open fails AC-04.1.

## Failure defenses

- Reaching `READY_FOR_GIT_APPROVAL` by calling `startExternalTransition` directly and skipping `resume` is not a success.
- Bypassing reconciliation, or seeding a fake ledger entry by hash, is not a success.
- Asserting only the final state without the lease, reservation and counter checks is not a success.

## Verification plan

- Task 1: fixture seeding and AC-01.
- Task 2: driver, per-task fake segment, AC-02 to AC-04.
- Task 3: mutation variants (AC-05), README line in `testing/` docs if the layout spec requires one.
- Command `pnpm run test:unit`; done bar `pnpm run done`.

## Unresolved questions

- Which fixture step writes the synthetic state: `real-graph-fixture.ts`, `pinned-codex-setup-fixture.mjs`, or the frozen-route workspace fixture? Trace it before sizing the seeding change.

## Assumptions

- The two-slice graph in `workflow/pinned-multi-task-preflight.spec.mjs` is a usable starting plan.
- Real ledger artifacts can be written through `ArtifactStore` for the seeded goal and policy text.
