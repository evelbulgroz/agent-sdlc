# Intent

Status: retired 2026-12-31 (implemented on `892d0d5`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

A pinned Codex plan is refused while it has any shape other than one task in one vertical slice. `pinnedPlanReadiness` reports `PIN_REQUIRES_SINGLE_TASK`, and the delivery lane agrees: slice closure, slice review, preflight and reconciliation all treat that one task as the whole plan. A feature that the API route would run as several atomic tasks therefore becomes several specs, several authorizations and several stops at `READY_FOR_GIT_APPROVAL`.

The API product plan already draws the feature boundary. A host that attaches the product quality policy admits at most five vertical or activation slices, with enabling slices outside that count, and each task stays inside the existing feasibility ceilings. This draft gives the pinned route that same plan shape. It does not raise the review budget, and it does not give Codex the API repair allowance.

## Goal

A pinned Codex run delivers a plan the same host would accept on the API route. Tasks stay atomic and run one quiescent segment at a time, in integration order. A slice closes only after every task in it is selected. Slice review runs per closed slice. One candidate preflight and one reconciliation run after the whole plan, and the shell still stops at `READY_FOR_GIT_APPROVAL` with no Git commit.

## Non-goals

- Do not raise the five-slice review budget, `maxLogicalDispatches`, or any per-task feasibility ceiling.
- Do not add a repair segment, an API failover, or a resumed Codex session across tasks.
- Do not run one Codex session for more than one task.
- Do not change API-route planning, execution, hashes or preflight.
- Do not add Git delivery or committed-tree verification.
- Do not rerun a failed check, a failed segment or a failed preflight.
- Do not resume a failed run from the last selected task. A later attempt is a new run from its own approved base and does not import that run's selections.
- Do not change `runMaxSegments` or the governor. A plan whose first attempts exceed that limit stays ineligible.
- Do not make `check-spec` reject a sixth counted slice. The API route does not, and authorize still applies the product quality policy.

## Owning context

workflow

## Touched surfaces

- cli/pinned-plan-readiness.ts
- cli/pinned-plan-readiness.spec.mjs
- cli/pinned-plan-start.spec.mjs
- cli/README.md
- workflow/pinned-task-sequence.ts
- workflow/pinned-task-sequence.spec.mjs
- workflow/pinned-codex-workflow.ts
- workflow/pinned-slice-closure.ts
- workflow/pinned-slice-membership.ts
- workflow/pinned-slice-membership.spec.mjs
- workflow/pinned-slice-qa.ts
- workflow/pinned-preflight-plan.ts
- workflow/pinned-task-selection.ts
- workflow/pinned-host-preflight.ts
- workflow/pinned-host-preflight-phase.ts
- workflow/pinned-multi-task-preflight.spec.mjs
- host/skill-templates/specification-workflow/SKILL.md
- host/pinned-route-authoring-guidance.spec.mjs

## Invariants and constraints

- A `2.0.0` manifest remains required, including for one task. Each task keeps an `implementation` block at `1.0.0` whose edits equal `authoredPaths`. `retirement`, `removedPaths`, `generatedOutputs`, `generatorCommand` and `dependencyMutations` stay denied when set. `PIN_REQUIRES_APPROVED_MANIFEST` and `UNSUPPORTED_TASK_MUTATION` stay. `PIN_REQUIRES_SINGLE_TASK` is removed.
- `check-spec` without `--implementation-route` is unchanged. With the flag, task count and slice count add no finding. Six vertical slices stay ready at `check-spec`, as they do without the flag. A host that attaches the product quality policy still rejects that plan at authorize because capacity 24 is below 28.
- `qualifyFrozenImplementationRoute` is not edited. It still denies `PLAN_EXCEEDS_SEGMENT_LIMIT` before any segment when the first-attempt count exceeds `runMaxSegments`. `check-spec` does not read that limit.
- The next task is chosen by `workflow/pinned-task-sequence.ts`. `workflow/pinned-codex-workflow.ts` calls that module and does not grow its own per-task loop. The current `configured` gate, which takes `integrationOrder[0]` and stops with `PINNED_FIRST_TASK_REQUIRED` when the task or its slice has `dependsOn` or another task is not pending, is replaced for every task after the first. The first task of the plan still has no task or slice dependency.
- The next segment starts only after the previous task is selected and its segment is quiescent. It is a new admission. It does not resume the previous Codex session. Selected tasks of a failed run stay selected in that run. Reopening it starts no later segment. A new run does not import those selections.
- The pre-segment command is a green baseline, not an acceptance check. It is the task's registered `verificationCommand` and it must already exit 0 on the tree that task inherits. It stores no receipt and discharges no `@ac` or `@case` obligation. The same command runs again on the candidate after the segment, and that run stores the verification receipt. `@ac` and `@case` receipts come from the acceptance runner after that verification, when a runner is present.
- The first task's baseline runs on the approved base tree. A later task's baseline runs on the replay of the tasks it depends on. That later command may exit non-zero on the approved base. It must exit 0 on the inherited replay before its segment starts. A non-zero exit on the inherited replay ends the run with the existing pinned check failure, starts no repair and starts no later segment, even when a task further on would make that command exit 0.
- Base host preflight, when the route opts in, runs once before the first segment and not before a later segment. A route without `hostPreflight` keeps the sandboxed checks.
- Slice membership lives in `workflow/pinned-slice-membership.ts`. A slice checkpoint is published only when every task in that slice is selected. This replaces `tasks.length !== 1` in `workflow/pinned-slice-closure.ts` and the `closesSlice` test in `workflow/pinned-codex-workflow.ts` that is true only when the slice has one task. One selected task of a larger slice publishes that task revision only. Slice review sees that slice's obligations. A slice pass does not open preflight while a later slice is open. An enabling slice records a verified checkpoint and does not open preflight.
- Candidate preflight runs once, after every slice has closed, on the replay of the full integration order. Host mode runs one candidate pass. Sandbox mode runs its qualification pass and its canonical pass once on that same tree. Neither mode runs those passes after an earlier slice.
- `RECONCILIATION_COMPLETED` is stored only when that full order replays to the candidate tree. Completing the first of several tasks does not write it. The proof is the reconciliation row in the runtime store, not the absence of `READY_FOR_GIT_APPROVAL`.
- Host-preflight hydration passes every distinct `targetPackage` in the plan. `workflow/pinned-host-preflight-phase.ts` no longer passes `planTasks[0]` alone. A candidate failure still names the last task in `integrationOrder`, from `workflow/pinned-host-preflight.ts`.
- `workflow/pinned-parent-closure.ts` already requires each predecessor task revision and each predecessor slice closure, so it is not edited. `length !== 1` in `workflow/pinned-final-review.ts`, `workflow/pinned-canonical-preflight.ts`, `workflow/pinned-preflight.ts` and `workflow/pinned-api-authority.ts` counts one event, admission or packet, and `workflow/quality-checkpoints.ts` takes the task it is given. Those are not plan-shape gates and are not edited. Any other pinned-lane production file that selects only `integrationOrder[0]` or `planTasks[0]`, or that denies a plan unless it has one task and one slice, may be edited by the task whose criteria that gate blocks. The edit stays within the ceilings.
- A one-task plan keeps one base check, one base host preflight when opted in, one slice closure, one candidate preflight and one reconciliation row, and still reaches `READY_FOR_GIT_APPROVAL` only after the final review.
- The pinned authoring section keeps schema versions `2.0.0` and `1.0.0` and gains no other digit. It does not restate the five-slice count. That count stays in the Task manifest section, which this change does not edit.
- Every new or edited file stays at most 500 lines and 20480 bytes. Do not edit `host/implementation-routes.md` (21247 bytes), `host/README.md` (19823 bytes), `cli/shell-driver.ts`, `cli/human-result.ts` or `cli/continuation.ts`. `workflow/pinned-codex-workflow.ts` is 14799 bytes and `workflow/pinned-host-preflight.ts` is 14560 bytes: the per-task loop goes in `workflow/pinned-task-sequence.ts`, and slice membership goes in `workflow/pinned-slice-membership.ts`. `workflow/pinned-slice-qa.ts` is 19471 bytes: replace its single-task comparison with a call and keep the file inside the ceiling. `cli/README.md` is 20028 bytes: rewrite the finding sentence in place and leave the file at or under 20480 bytes, about 450 bytes of room.

## Public contract impact

`check-spec --implementation-route` no longer reports `PIN_REQUIRES_SINGLE_TASK`, and `cli/README.md` drops that code. The same paragraph says that `shell start` can accept a plan which qualification then denies with `PLAN_EXCEEDS_SEGMENT_LIMIT` when the first attempts exceed `runMaxSegments`. The specification skill's pinned plan-shape and base-tree bullets describe the shared API shape, call the pre-segment check a baseline, and keep one segment per task and no repair. Single-task event kinds, host-preflight opt-in and the final stop at `READY_FOR_GIT_APPROVAL` stay. A failed run is not resumed.

## Acceptance criteria

1. AC-01: A pinned plan uses the API plan shape. Given `check-spec --implementation-route` and a `2.0.0` manifest. Then task count alone does not make the plan ineligible, and no finding uses `PIN_REQUIRES_SINGLE_TASK`. Cases: AC-01.1: a single-task manifest has empty findings and `ready` true; AC-01.2: two vertical slices with one task each have empty findings and `ready` true; AC-01.3: two dependent tasks in one vertical slice have empty findings and `ready` true; AC-01.4: an enabling slice followed by one vertical slice has empty findings and `ready` true; AC-01.5: six vertical slices add no count finding and `ready` matches the same check without the flag; AC-01.6: a missing manifest, a `1.0.0` manifest and a task that sets `generatedOutputs` still produce only `PIN_REQUIRES_APPROVED_MANIFEST` or `UNSUPPORTED_TASK_MUTATION`; AC-01.7: `cli/README.md` names the remaining finding codes, does not name `PIN_REQUIRES_SINGLE_TASK`, says qualification can still deny with `PLAN_EXCEEDS_SEGMENT_LIMIT` after `shell start` has accepted the plan, and the file is at or under 20480 bytes.
2. AC-02: `shell start` refuses only the remaining defects. Given `shell start --implementation-route` and a complete spec. Then a legal multi-task plan is not stopped for task count, and a missing manifest still stops before a run exists. Cases: AC-02.1: a two-task `2.0.0` plan whose only former defect was task count returns its brief; AC-02.2: a missing manifest returns `stop` with `PINNED_PLAN_INELIGIBLE`, creates no run directory and makes no governor call; AC-02.3: `shell start` without the route sends no route flag and adds no `pinnedRoute` key.
3. AC-03: Tasks run as separate segments in integration order. Given a plan of two tasks. Then the second segment starts only after the first task is selected and its segment is quiescent, on a new admission. Cases: AC-03.1: the first task's baseline check runs on the approved base tree, stores no receipt and discharges no `@ac` obligation; AC-03.2: the second task's baseline check runs on the replay of the first task and must exit 0 there before its segment, while the same command may exit non-zero on the approved base; AC-03.3: a non-zero baseline on the inherited tree stores the existing pinned check failure, starts no repair and starts no later segment; AC-03.4: when the route opts in, the base host preflight runs only before the first segment; AC-03.5: a governor whose `runMaxSegments` is 1 denies the plan with `PLAN_EXCEEDS_SEGMENT_LIMIT` and starts no segment; AC-03.6: a segment that ends with no selected task, including an admission with no outcome and a recovered segment that promotes no candidate, starts no later task; AC-03.7: reopening the failed run starts no later segment, and a new run starts from its own approved base without the failed run's selections.
4. AC-04: A slice closes only as a whole. Given a slice with two tasks. Then one selected task publishes that revision and does not open slice review or preflight. Cases: AC-04.1: the second selection publishes one closure whose replay equals both deltas; AC-04.2: slice review lists only that slice's obligations, and a pass does not open preflight while a later slice is pending; AC-04.3: an enabling slice records a verified checkpoint and does not open preflight; AC-04.4: a one-task slice still closes when that task is selected; AC-04.5: a plan whose first slice is enabling with one task, and whose second slice is vertical with two tasks, verifies the enabling slice before either vertical task is reviewed and closes the vertical slice only after both of its tasks are selected.
5. AC-05: Preflight and reconciliation cover the finished plan. Given every slice has closed. Then one candidate preflight runs on the full integration replay, and reconciliation is stored for that order. Cases: AC-05.1: host mode runs one candidate preflight, and sandbox mode runs its qualification and canonical passes once, both on that tree; AC-05.2: neither mode runs those passes after an earlier slice; AC-05.3: the runtime store has no `RECONCILIATION_COMPLETED` row after the first of two tasks and has one row for the full order after it replays, and `READY_FOR_GIT_APPROVAL` is not that proof; AC-05.4: a one-task plan still stores one reconciliation row and reaches `READY_FOR_GIT_APPROVAL` after the final review; AC-05.5: a candidate host-preflight failure names the last task in the integration order, and hydration was given every distinct `targetPackage` in the plan; AC-05.6: the enabling-then-two-task plan from AC-04.5 runs that preflight only after the vertical slice has closed, on the replay of all three tasks.
6. AC-06: The authoring section states the shared shape and adds no second cap. Given the pinned route section of the specification skill. Then it admits the same slices and tasks as an API product plan and keeps the schema, the denied fields and no repair. Cases: AC-06.1: the section no longer requires exactly one task in exactly one vertical slice and no longer rules out an enabling slice; AC-06.2: it points at the Task manifest section for the limits and contains no digit other than the schema versions; AC-06.3: the section calls the pre-segment check a baseline that must already exit 0, says the first task's check must pass on the base tree before Codex starts, says a later task's check must pass on the tree it inherits, and says the baseline stores no acceptance receipt; AC-06.4: a failed check still ends the run with no repair attempt.

## Failure defenses

- Deleting `PIN_REQUIRES_SINGLE_TASK` while `PINNED_FIRST_TASK_REQUIRED` still rejects a successor, a dependency or a plan where another task is not pending is not a success. The run must walk the integration order or refuse before a segment.
- Leaving the per-task loop inline in `workflow/pinned-codex-workflow.ts`, or hydrating host preflight from `planTasks[0]` alone, is not a success.
- A Codex session that continues into the next task is not a success.
- Publishing a slice checkpoint, slice review, candidate preflight or `RECONCILIATION_COMPLETED` before every task of that scope is selected is not a success.
- Rolling back a task that already selected, starting a repair after a failed check, or resuming the failed run at the next task is not a success.
- A baseline that is red on the inherited tree still ends the run. A later task's baseline may be red on the approved base.
- Treating the baseline exit as an `@ac` receipt, or storing a receipt for the baseline, is not a success.
- An admission without an outcome, or a segment that promotes no candidate, starts no command and does not advance to the next task.
- Copying the five-slice count into the pinned authoring section, or editing the Task manifest section, is not a success.

## Verification plan

- AC-01 and AC-02 are proved in `cli/pinned-plan-readiness.spec.mjs` and `cli/pinned-plan-start.spec.mjs`. The existing cases that expect `PIN_REQUIRES_SINGLE_TASK` for two tasks, or for an enabling task followed by a vertical task, are rewritten to these cases. Their assertions are replaced, not dropped.
- AC-03 is proved in `workflow/pinned-task-sequence.spec.mjs` with a scripted segment and no model call. AC-03.5 calls the existing qualifier and does not edit `workflow/qualify-frozen-route.ts`. AC-03.6 includes the admission with no outcome and the recovered segment. AC-03.7 reopens the failed run and starts a separate run.
- AC-04 is proved in `workflow/pinned-slice-membership.spec.mjs`. AC-04.5 uses one plan with an enabling slice and a two-task vertical slice.
- AC-05 is proved in `workflow/pinned-multi-task-preflight.spec.mjs`, including the one-task regression and the same mixed plan. AC-05.3 reads the reconciliation row from the runtime store after the first task and after the full replay. It makes no model call.
- AC-06 is proved in `host/pinned-route-authoring-guidance.spec.mjs`. The assertions that require one task and that rule out an enabling slice are replaced by AC-06. The assertions that the section contains `must pass on the base tree before Codex starts` and `names a spec file the task has not created yet` stay. The grammar-block hash and the Task manifest paragraphs stay as they are.
- Each task's command is `pnpm run test:unit`. The package done bar remains `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- This host declares no productEvidence, so this goal has no obligations file.

## Unresolved questions

_None_

## Assumptions

- This draft is implemented directly, not through an engine run, so its manifest stays schema `1.0.0`.
- A live multi-task run also needs a qualified governor whose `runMaxSegments` covers one first segment per task. The native rehearsal fixture uses 1, so that fixture cannot admit this plan until that limit is qualified. This draft does not change the fixture or the governor.
- File sizes named above were measured on 2026-12-31.
