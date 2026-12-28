# Intent

`check-spec` is blind to the implementation route. It rejects `--implementation-route` outright (`INVALID_INPUT: --implementation-route is not valid for check-spec`), and `shell start` runs its internal `check-spec` without the route. A spec for the pinned Codex route (`--implementation-route codex-cli`) therefore reports `ready: true` with a plan the route cannot deliver, and the defect surfaces later:

- A plan with more than one task cannot finish. Two tasks in the first slice, or an enabling slice before the vertical slice, run the first task and stop at `PINNED_QA_HANDOFF_PENDING`. Two single-task vertical slices pass QA for the first slice and are then denied with `PINNED_PREFLIGHT_PLAN_UNAVAILABLE` when a preflight runner is present. In each case the cause is that the QA and preflight handoff supports only a complete single-task delivery slice (`host/implementation-routes.md`). The run is spent and the plan has to be rewritten.
- A task with generated outputs, a generator command, dependency mutations, retirement or removed paths is rejected only by `qualifyFrozenImplementationRoute` (`UNSUPPORTED_TASK_MUTATION`), after the run exists and has been authorized.
- A missing or `1.0.0` manifest is refused by `shell start` on a trusted launcher (`TASK_PLAN_INVALID` from `pinnedStartInputs`), but `check-spec` reports it as ready and the stock preview shows a brief for it.

Fitness-app spec 03 stopped at `PINNED_QA_HANDOFF_PENDING` on its first run for exactly the first cause. These rules depend only on the task manifest, so they can be checked before any run exists.

Two related defects are already rejected by `check-spec` and are out of scope here. A `2.0.0` task whose `implementation` block is missing or differs from `authoredPaths` fails manifest validation as `INVALID_CONTRACT`. A semicolon inside case text fails as `INVALID_CASE`.

## Goal

`check-spec` accepts `--implementation-route <route-id>` and, when given, adds a `pinnedRoute` report listing the plan defects that need only the task manifest. A non-empty list makes `ready` false. `shell start --implementation-route` passes the route to its internal check and refuses with the same findings, shown to the operator, before any run directory exists. Without the flag, output and behavior are unchanged.

## Non-goals

- Do not change the deny reasons, order or outcome of `qualifyFrozenImplementationRoute`, the pinned execution, the QA and preflight handoff, or any run state. Exporting its mutation predicate is the only edit there. The new check is a pre-run filter, not a replacement.
- Do not change manifest validation, or report as findings the defects it already rejects.
- Do not check `checkIds`, `verificationCommand` or edit paths against the host's registered commands and readable paths. A later spec can add that, because the resolved route already carries both.
- Do not add model calls, governor calls, or checks that need the approval envelope or base tree. Those stay in the qualifier.
- Do not detect fragile test assertions, type-shape claims or UI hooks in acceptance criteria. That stays in guidance.
- Do not change the acceptance-criteria grammar, and do not raise any ceiling.
- Do not touch the fitness-app repository, qualify a canary, or pass `--skip-canary`.

## Owning context

agent-sdlc spec ingress in `cli`.

## Touched surfaces

- cli/arguments.ts
- cli/commands/maintenance.ts
- cli/pinned-plan-readiness.ts
- cli/pinned-plan-readiness.spec.mjs
- cli/shell-driver.ts
- cli/spec-prompt-start.ts
- cli/pinned-plan-start.spec.mjs
- cli/shell-start.spec.mjs
- cli/human-result.ts
- cli/README.md
- workflow/qualify-frozen-route.ts

## Invariants and constraints

- `check-spec` without `--implementation-route` returns the same keys and values as before. `pinnedRoute` is present only when the flag is given.
- `pinnedRoute` is `{routeId, findings}`. It is present whenever the flag is given and the command returns a result, including when the spec itself is incomplete.
- The route id is resolved with `resolveImplementationRouteCapability`, so an unknown or invalid route fails the same way it does for `shell start`.
- A finding is `{code, taskId, message}` and `taskId` is null for plan-level findings. The codes are `PIN_REQUIRES_APPROVED_MANIFEST` for a missing or `1.0.0` manifest, `PIN_REQUIRES_SINGLE_TASK`, and `UNSUPPORTED_TASK_MUTATION`. All findings that apply are listed, not only the first. A task gets one `UNSUPPORTED_TASK_MUTATION` finding whose message names every unsupported field it sets.
- The mutation predicate returns the unsupported field names, is exported from `workflow/qualify-frozen-route.ts`, and is used by both callers. It is not copied.
- A plan is single-task when `tasks.length` is 1. Manifest validation requires every slice to have a task, so a plan with a second slice has at least two tasks and fails that rule.
- The flag adds one read, the host profile, and starts no process and creates no file.
- When `shell start` refuses on findings, its result carries `pinnedRoute` and its continuation is `stop` with reason `PINNED_PLAN_INELIGIBLE`. `SPEC_PROMPT_OVERSIZED` takes precedence when both apply, and `pinnedRoute` is still carried.
- `cli/shell-driver.ts`, `cli/human-result.ts` and `cli/arguments.ts` stay within 500 lines and 20480 bytes each.

## Public contract impact

`check-spec` gains one optional flag and one optional `pinnedRoute` key in its JSON result. `shell start --implementation-route` gains the `pinnedRoute` key and the `PINNED_PLAN_INELIGIBLE` stop on refusal. On a trusted launcher that refusal replaces the `TASK_PLAN_INVALID` error for a missing or `1.0.0` manifest. The stock preview now refuses such a plan instead of showing a brief. No receipt, artifact or hash input changes. `cli/README.md` documents the flag, the finding codes and the stop reason.

## Acceptance criteria

1. AC-01: The flag is accepted and output without it is unchanged. Given a complete spec and a host that configures the route. Then `check-spec` accepts `--implementation-route` and reports `pinnedRoute` only when the flag is given. Cases: AC-01.1: with a configured route id the result has a `pinnedRoute` object naming the route id; AC-01.2: without the flag the result has no `pinnedRoute` key and a plan with route defects stays ready; AC-01.3: an unconfigured route id fails with `OPERATION_NOT_PERMITTED` and reason `IMPLEMENTATION_ROUTE_NOT_CONFIGURED`; AC-01.4: an incomplete spec still reports `pinnedRoute` with its findings.
2. AC-02: Only a single-task `2.0.0` plan is ready on the pinned route. Given a complete spec and the route flag. Then the plan-level findings name each manifest defect and `ready` is false unless there are none. Cases: AC-02.1: a valid single-task `2.0.0` manifest gives empty findings and `ready` true; AC-02.2: no manifest gives `PIN_REQUIRES_APPROVED_MANIFEST` with a null `taskId`; AC-02.3: a single-task `1.0.0` manifest gives only `PIN_REQUIRES_APPROVED_MANIFEST`; AC-02.4: a `2.0.0` manifest with two dependent tasks in one vertical slice gives only `PIN_REQUIRES_SINGLE_TASK`; AC-02.5: a `2.0.0` manifest with an enabling task followed by a vertical task gives only `PIN_REQUIRES_SINGLE_TASK`.
3. AC-03: Unsupported mutations are named. Given a single-task `2.0.0` manifest that `check-spec` accepts without the flag and declares an unsupported mutation. Then the findings hold `UNSUPPORTED_TASK_MUTATION` naming the task and `ready` is false. Cases: AC-03.1: a non-empty `generatedOutputs` with its required `generatorCommand`, where the message names both fields; AC-03.2: a non-null `generatorCommand` with empty `generatedOutputs`; AC-03.3: a non-empty `dependencyMutations` whose package manifest is an authored path; AC-03.4: a non-empty `removedPaths` without `retirement`; AC-03.5: `retirement` set to true.
4. AC-04: The human output of `check-spec` shows the findings. Given a `check-spec` result with `pinnedRoute` findings. Then the human text lists each finding. Cases: AC-04.1: each finding prints its code and message; AC-04.2: a result without `pinnedRoute` prints the same text as before.
5. AC-05: `shell start` refuses an ineligible plan before a run exists. Given `shell start --implementation-route` with a complete spec. Then a plan with findings is refused with those findings and a plan without findings proceeds as before. Cases: AC-05.1: a two-task `2.0.0` plan on a trusted launcher returns `ready` false, `pinnedRoute` with `PIN_REQUIRES_SINGLE_TASK` and a `stop` continuation with reason `PINNED_PLAN_INELIGIBLE`; AC-05.2: that refusal creates no run directory and makes no governor call; AC-05.3: a missing manifest is refused the same way in the stock preview; AC-05.4: a valid single-task `2.0.0` plan still returns its brief; AC-05.5: `shell start` without the route sends no route flag to `check-spec`.
6. AC-06: The operator sees why `shell start` refused. Given a `shell start` refusal with `pinnedRoute` findings. Then the human text names the stop reason and each finding. Cases: AC-06.1: the text contains `PINNED_PLAN_INELIGIBLE` and the code and message of each finding; AC-06.2: a refusal without `pinnedRoute` prints the same text as before.

## Failure defenses

- Enforcing the rules only in documentation, or only inside `qualifyFrozenImplementationRoute` after the run exists, is not a success.
- Copying the qualifier's mutation predicate into the new module instead of sharing it is not a success.
- Making `ready` depend on the route when the flag is absent, or adding `pinnedRoute` to output without the flag, is not a success.
- Refusing in `shell start` as `SPEC_INCOMPLETE`, or without the findings in both JSON and human output, is not a success.
- Cases proved against a stubbed `check-spec` instead of the real command path are not a success.
- Deleting or weakening the existing preview test is not a success. It keeps its assertions about stale confirmation and never starting unpinned.

## Verification plan

- The enabling task exports the mutation predicate and owns no criteria. The existing `workflow/qualify-frozen-route.spec.mjs` proves its deny behavior is unchanged.
- The readiness task owns AC-01 to AC-04 in the new file `cli/pinned-plan-readiness.spec.mjs`. The start refusal task owns AC-05 and AC-06 in the new file `cli/pinned-plan-start.spec.mjs`. Each case is a `node:test` title citing `@ac` and `@case`.
- The command cases run the real `runCli` in a temp root with a synthetic host profile from `testing/shell-driver-support.ts`, so no real run directory is created. The trusted launcher cases follow the setup in `cli/pinned-shell-start.spec.mjs`.
- The existing preview test in `cli/shell-start.spec.mjs` uses the route without a manifest. The start refusal task gives it a valid single-task `2.0.0` manifest and updates the expected `start` argv to include that file.
- The command for all three tasks is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- After this lands, run `check-spec --implementation-route codex-cli` on a fitness-app spec with a two-task manifest as the end-to-end check. It is not part of the acceptance criteria.

## Unresolved questions

_None_

## Assumptions

- The pinned route's single-task delivery limit holds for every embedding, because the trusted `preflightRunner` path also qualifies only a complete single-task delivery slice.
- Earlier spec: docs/specs/drafts/02-specification-template-covers-pinned-route-authoring.md
- This change is implemented directly, not through an engine run, so its own three-task `1.0.0` manifest is not a pinned route plan.
