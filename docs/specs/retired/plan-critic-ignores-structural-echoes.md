# Intent

Status: retired 2026-12-08 (implemented on `c984e49`). This file is no longer a `check-spec` goal.

Ready for `shell start`. This host profile declares no `productEvidence`, so this goal has no obligations file.

## Goal

The plan critic copy omits a task `acceptanceCriteria` array when the task has a `sliceId` and that array is deeply equal to the slice array. The stored plan keeps the array. The plan rubric tells the critic not to flag a task because its `verificationCommand` differs from an evidence adapter argv. Before `taskPlanFrozen` becomes true, the packed plan and the QA prompt are measured, and a result over the existing ceiling refuses the freeze and names the byte count.

Fitness-app plan reviews accepted the same two findings on several deletion runs. The rubric says acceptance criteria live on slices and are not duplicated on tasks. Readiness copies the slice array onto the task when the task field is absent, so the packed immutable plan shows both. Menu-2, page, port-3, and cleanup each drew that finding. A second finding compared `verificationCommand` `["pnpm","--filter","@fitness-app/pwa-frontend","test"]` with the allowlisted evidence argv `node scripts/product-unit-evidence.mjs` or `node scripts/product-browser-evidence.mjs`. Those are different commands. Port-2 and the 2026-11-28 cleanup run both drew that finding. Run `2026-11-26-conditioning-delete-port` also blocked with `INVALID_CONTRACT` because the plan critic document exceeded 20480 bytes, before an implementer ran. Measuring the same ceilings at freeze keeps that refusal in front of implementer spend.

## Non-goals

- Do not raise `PLAN_DOCUMENT_MAX_BYTES`, the 24576-byte prompt ceiling, or the 1000-line prompt ceiling.
- Do not edit `policy/task-planner/task-readiness.ts` or `policy/contracts/dag-schema.ts`. Readiness still copies the slice criteria onto the stored task.
- Do not drop a critic finding after the model returns it. The packer and the rubric change what the model is shown and told.
- Do not change a task `verificationCommand` to the evidence adapter argv. The wrapper command stays.
- Do not remove the rubric sentence that says raw manifests keep acceptance criteria on slices rather than on tasks.
- Do not qualify the canary, and do not pass `--skip-canary`.
- Do not resume a halted conditioning-delete run.

## Owning context

`review/critic-input-packing.ts` in agent-sdlc.

## Touched surfaces

- review/critic-input-packing.ts
- review/critic-input-packing.spec.mjs
- review/defaults/protocol/plan.md
- workflow/nodes/planning.ts
- workflow/nodes/planning.spec.mjs

## Invariants and constraints

- `packPlanDocument` does not mutate its plan argument. After the call, a task that had `acceptanceCriteria` still has that array on the stored object.
- The critic copy omits `tasks[].acceptanceCriteria` only when the task has `sliceId` and the task array is deeply equal to `slices[].acceptanceCriteria` for that slice. A task array that differs from the slice array stays in the critic copy. A task without `sliceId` keeps its array in the critic copy.
- `PLAN_DOCUMENT_MAX_BYTES` stays 20480. A v2 critic document above that still throws `INVALID_CONTRACT` and names 20480.
- The Declared Execution section of `review/defaults/protocol/plan.md` gains one sentence: a task `verificationCommand` and an evidence adapter argv are different commands, and the critic does not flag a task because they differ. The existing sentence that asks for one exact allowlisted verification argv stays.
- The Vertical Slice Ownership sentence that forbids duplicating acceptance criteria on `tasks[]` in a raw manifest stays. The packer omission is what the runtime critic sees. The rubric sentence stays for raw manifests.
- Both sites that set `taskPlanFrozen` to true measure before the transition. Those sites are the no-P1 plan-critic result and the `accept_residual` reply. The measure calls `packPlanDocument` on the stored plan and `buildPhasePrompt` with phase `qa`, `specSummary` from the draft goal, `acceptanceCriteria` from the draft, and `testExcerpts` set to 8192 `e` characters.
- If `packPlanDocument` throws `INVALID_CONTRACT`, or `buildPhasePrompt` throws `INPUT_OVERSIZED`, the node does not transition to `PREPARING_WORKSPACE` and `taskPlanFrozen` stays false. The thrown error names the byte count.
- A draft that already fits still freezes. This check does not add a new ceiling.
- `review/defaults/protocol/plan.md` is loaded by `loadRubric`. It is not an input to `workflowHash`, `implementerRoleHash`, or `boundedPlanningHash`. `workflow/nodes/planning.ts` and `review/critic-input-packing.ts` are outside `boundedPlanningHash`. This edit does not require a new canary qualification.
- Each touched file stays at or under 500 lines and 20480 bytes. On 2026-11-28, `review/critic-input-packing.ts` is 172 lines and 5426 bytes, its spec is 333 lines and 13427 bytes, `plan.md` is 13 lines and 3061 bytes, `workflow/nodes/planning.ts` is 423 lines and 14054 bytes, and its spec is 243 lines and 10149 bytes.

## Public contract impact

None. No host profile, HTTP, or OpenAPI change. The stored task plan still has the readiness copy of the slice criteria. Only the critic document omits an equal copy. Declared verification commands stay as authored.

## Acceptance criteria

1. AC-05: The critic copy drops a task criterion array that repeats the slice array. Given a schema 2.0.0 plan whose slice `behavior` has `acceptanceCriteria` `['AC-01', 'AC-02']` and whose task has `sliceId` `behavior` and the same array. Then `packPlanDocument` returns text that does not contain that task array, and the plan object still has the array on the task after the call. Cases: AC-05.1: the equal array is absent from the critic copy and present on the stored task; AC-05.2: Given the task array is `['AC-01']` and the slice array is `['AC-01', 'AC-02']`. Then the critic copy still contains the task array `AC-01`.
2. AC-06: The plan rubric tells the critic that a verification command and an evidence argv are different. Given `loadRubric` for phase `plan` on this package. Then the rubric text contains the sentence that a task `verificationCommand` and an evidence adapter argv are different commands and that the critic does not flag a task because they differ, and it still contains the sentence that acceptance criteria are not duplicated on `tasks[]`. Cases: AC-06.1: both the new sentence and the raw-manifest sentence are present.
3. AC-07: Plan freeze refuses a document that is already over the ceiling and names the byte count. Given the no-P1 freeze path and a draft whose acceptance-criterion text is 30000 `s` characters. Then the node throws `INPUT_OVERSIZED` or `INVALID_CONTRACT`, the error names the byte count, the snapshot does not enter `PREPARING_WORKSPACE`, and `taskPlanFrozen` stays false. Cases: AC-07.1: the oversized QA assembly refuses the no-P1 freeze; AC-07.2: Given the same oversized draft and an `accept_residual` reply. Then that freeze path also leaves `taskPlanFrozen` false and names the byte count; AC-07.3: Given a draft whose goal is `Make the result visible.` and whose acceptance criterion is one short `AC-01` line, and a plan document under 20480 bytes. Then `taskPlanFrozen` becomes true.

## Failure defenses

- Deleting `acceptanceCriteria` from the stored plan is not a success.
- Omitting a task array that is not deeply equal to the slice array is not a success.
- Adding a filter that discards a plan-critic finding after the model returns it is not a success.
- Replacing `verificationCommand` with `node scripts/product-unit-evidence.mjs` or `node scripts/product-browser-evidence.mjs` is not a success.
- Freezing a plan after `packPlanDocument` or the QA `buildPhasePrompt` has thrown is not a success.
- Raising either ceiling so the oversized fixture fits is not a success.
- Removing the raw-manifest sentence that forbids duplicated criteria on `tasks[]` is not a success.

## Verification plan

- `review/critic-input-packing.spec.mjs` proves AC-05 and AC-06. Each new title cites one `@ac` and exactly one `@case`. AC-06 reads the plan rubric through `loadRubric`.
- `workflow/nodes/planning.spec.mjs` proves AC-07 on the no-P1 path and the `accept_residual` path. Each new title cites one `@ac` and exactly one `@case`.
- The existing packing tests for the 20480-byte ceiling stay.
- Exception to the package done bar: task `verificationCommand` stays `["pnpm", "run", "test:unit"]` because the manifest accepts one `pnpm run` script argv, this host has no `commandPolicy.repositoryScripts`, and execution allows that unfiltered argv only for `test:unit`. Before this spec is claimed done, run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay` once. That operator bar is not a task argv, and this change does not add a host repository script.

## Unresolved questions

_None_

## Assumptions

- On 2026-11-28, `packPlanDocument` copies `immutableTaskPlan` from `projectTaskPlan` after removing `evidenceObligations`. That projection keeps `tasks[].acceptanceCriteria`. The wrapper task summary in the same document does not include `acceptanceCriteria`. The critic sees the array on the immutable tasks. Readiness assigns the task array when the task field is present and otherwise assigns the slice array, then stores that copy. This spec does not change that assignment.
- The plan rubric file is `review/defaults/protocol/plan.md`. Declared Execution is the section that asks for one exact allowlisted verification argv. Vertical Slice Ownership is the section that says criteria are not duplicated on `tasks[]`.
- `currentCanaryBindings` hashes the workflow document, the bounded planning files, the implementer role document, and the model policy. `loadRole` hashes the role JSON. `plan.md` is not one of those inputs. `workflowHash` stays put when only this rubric sentence changes.
- The QA measure uses an 8192-byte `testExcerpts` reservation because the real callbacks do not exist at plan freeze. Preflight log excerpts are also absent at freeze. A prompt that fits here can still grow at QA time when the log is appended. The freeze check is the spec, the criteria, the rubric, and that reservation.
- The two freeze assignments are in `workflow/nodes/planning.ts`: the transition after a plan critic result with no P1, and the transition after `accept_residual`.
- Case ids AC-05 and AC-06 are unused in `review/critic-input-packing.spec.mjs` on 2026-11-28. That file already cites AC-01 through AC-04. AC-07 is unused in `workflow/nodes/planning.spec.mjs`.
