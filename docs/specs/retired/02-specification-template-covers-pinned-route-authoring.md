# Intent

The engine's `host/skill-templates/specification-workflow/SKILL.md` teaches a host agent how to write a spec for `shell start`. It says nothing about the extra constraints of the pinned Codex route (`--implementation-route codex-cli`), so a host agent writes a spec that `check-spec` accepts and that then fails in a run. Fitness-app specs 01, 02 and 03 lost more than ten runs to constraints the template does not state:

- The route delivers only a plan with one task in one vertical slice. Two tasks in the first slice, or an enabling slice first, stop at `PINNED_QA_HANDOFF_PENDING` even with a QA governor. Two single-task vertical slices pass QA for the first slice and are then denied with `PINNED_PREFLIGHT_PLAN_UNAVAILABLE` when a preflight runner is present. A correct plan without a QA governor also stops at `PINNED_QA_HANDOFF_PENDING`, so that code does not identify a bad plan.
- A task manifest is always required, although the template says to write one only when a run needs more than one task. It must be version `2.0.0`, and its task needs an `implementation` block whose edits equal `authoredPaths`, whose edit modes fit the base tree, and whose `checkIds` include a registered check with the same argv as `verificationCommand`.
- Retirement, removed paths, generated outputs, generator commands and dependency mutations are denied.
- The registered check runs on the base tree before Codex starts. A check that fails there ends the run with `PINNED_CHECK_BASELINE_FAILED`, for example `node --test` on a spec file that does not exist yet.
- There is no repair loop, so a candidate that fails its check ends the run as `FAILED`.
- Cases are split on semicolons, so `check-spec` rejects a criterion with a semicolon inside case text as `INVALID_CASE`.
- Acceptance criteria that assert computed CSS or a third-party component's role and ARIA attributes failed on the first attempt, because the spec author had not observed what the test environment renders.
- The engine runs only the host's registered check argv. When that argv includes the type checker, a candidate that passes the test runner but not the type checker fails.

The fitness-app host skill now carries these rules locally. The engine template is the shared home for the route contract, so any host on this route needs them there.

## Goal

The engine specification template has a short section for the pinned route that states the constraints above as authoring rules, points to `host/implementation-routes.md` as the owner of route limits, and keeps every existing section, grammar rule and ceiling pointer unchanged. A test pins the section so the guidance cannot be dropped silently.

## Non-goals

- Do not change `check-spec`, the case grammar, any ceiling, the pinned route behavior, or any run state.
- Do not make `check-spec` reject multi-task plans or fragile assertions on the pinned route. Multi-task plans are a separate spec, and semicolons in case text are already rejected.
- Do not restate numeric limits from `host/implementation-routes.md` or `policy/README.md` in the template.
- Do not edit the host-owned skill in the fitness-app repository, and do not touch that repository.
- Do not qualify a canary, and do not pass `--skip-canary`.

## Owning context

agent-sdlc host skill templates in `host`.

## Touched surfaces

- host/skill-templates/specification-workflow/SKILL.md
- host/pinned-route-authoring-guidance.spec.mjs

## Invariants and constraints

- The new section is headed `## Pinned route authoring` and sits after `## Task manifest`. It is plain guidance and adds no new template field, flag or file.
- The section names `--implementation-route`, points to `$AGENT_SDLC_PATH/host/implementation-routes.md` for limits, and copies no limit from it. The only digits in the section are the schema versions `2.0.0` and `1.0.0`.
- The first sentence of the section says its rules apply only when the run uses `--implementation-route`. Guidance for other specs is unchanged, including schema `1.0.0` manifests.
- The section does not present `PINNED_QA_HANDOFF_PENDING` as a sign of a bad plan.
- Existing headings, the acceptance-criteria grammar block and the `$AGENT_SDLC_PATH/policy/README.md` pointers stay as they are, and the existing assertions in `host/skill-templates.spec.mjs` and `host/spec-authoring-contract.spec.mjs` keep passing.
- `host/skill-templates/specification-workflow/SKILL.md` stays under the size the existing packing and template checks accept.

## Public contract impact

None. The template is guidance read by host agents. No flag, receipt, artifact or hash input changes.

## Acceptance criteria

1. AC-01: The template states the scope and plan shape of the pinned route. Given the template text. Then its pinned route section limits its rules to runs that use the route flag and requires a manifest with one task in one vertical slice. Cases: AC-01.1: the first sentence says the rules apply only with `--implementation-route`; AC-01.2: the section requires exactly one task in exactly one vertical slice and rules out an enabling slice; AC-01.3: the section requires a `2.0.0` task manifest even for a single task.
2. AC-02: The template states what the task may declare. Given the template text. Then the section describes a valid `implementation` block and names every denied task field. Cases: AC-02.1: the section says the `implementation` block has its own schema version `1.0.0` and its `edits` paths equal `authoredPaths`; AC-02.2: the section says `create-text` is for a path absent from the base tree and `replace-text` is for an existing text file; AC-02.3: the section says `checkIds` includes a registered check whose argv equals `verificationCommand`; AC-02.4: the section says `retirement`, `removedPaths`, `generatedOutputs`, `generatorCommand` and `dependencyMutations` are denied when set.
3. AC-03: The template states how the check decides the run. Given the template text. Then the section says the registered check must pass on the base tree and that a failed candidate is not repaired. Cases: AC-03.1: the section says the check must pass on the base tree before Codex starts and names a missing spec file as a cause of failure; AC-03.2: the section says a candidate that fails its check ends the run with no repair attempt; AC-03.3: the section says a type error fails the run only when the registered check argv includes the type checker, and tells the author to state existing type shapes.
4. AC-04: The template states the acceptance criteria hazards. Given the template text. Then the section covers semicolons in case text and fragile UI assertions. Cases: AC-04.1: the section says `check-spec` rejects a semicolon inside case text as `INVALID_CASE`; AC-04.2: the section tells the author to assert a `data-*` attribute or test id the task controls; AC-04.3: the section tells the author not to assert computed CSS or the role and ARIA attributes of a third-party component.
5. AC-05: The template defers limits and keeps existing guidance. Given the template text. Then the section points to the route document without copying a limit, and the existing headings and grammar block are preserved. Cases: AC-05.1: the section points to `$AGENT_SDLC_PATH/host/implementation-routes.md`; AC-05.2: the section contains no digit after `2.0.0` and `1.0.0` are removed; AC-05.3: every heading that existed before this change is present in its original order and the new heading comes after `## Task manifest`; AC-05.4: the acceptance criteria grammar block is unchanged.

## Failure defenses

- Putting the guidance in `host/implementation-routes.md` only, or in a new file the template does not mention, is not a success.
- A test that only checks the file is non-empty or contains the word pinned is not a success. Each case must match the specific rule, not only a keyword from it.
- Changing `check-spec` to enforce the rules instead of documenting them is out of scope and is not a success.

## Verification plan

- The task owns AC-01 to AC-05 in the new file `host/pinned-route-authoring-guidance.spec.mjs`. Each case is a `node:test` title citing `@ac` and `@case`. The test reads the template file and slices the section between its heading and the next `## ` heading or the end of the file.
- The task command is `pnpm run test:unit`. The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- The fitness-app host skill and the engine template may state the same rules, and the host skill defers to the template for the engine contract.
- A later spec can make `check-spec` enforce the plan and manifest rules on the pinned route.
- This change is implemented directly, not through an engine run. This repository's host profile has no `implementationRoutes`, so the sibling `1.0.0` manifest is not a pinned route example.
