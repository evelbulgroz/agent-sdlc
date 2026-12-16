# Intent

Status: retired 2026-12-16 (implemented on `297a971`). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

Fitness-app run `2026-12-15-pwa-training-period-summary` reached authorize with six vertical slices and halted because quality review capacity 24 is below the required 28. `check-spec` had reported that plan ready. The successor merged two domain slices into one task to fit five. Authors cannot see that run-level count in the skill template or in `policy/README.md`.

## Goal

Authors reading the engine specification skill see that a default product plan admits at most five slices whose kind is vertical or activation, and that one further such slice is a later spec file. `policy/README.md` records the capacity formula, the values that make five fit in 24 logical dispatches and six require 28, and that `check-spec` does not enforce the count.

The split is at a contract boundary. The later spec is `docs/specs/drafts/<later-slug>.md` and sibling `docs/specs/drafts/<later-slug>.tasks.json`. Its Assumptions contain one bullet of the form `Earlier spec: <repository-relative path of the earlier markdown>.` Its Acceptance criteria do not copy a line from the earlier file. Merging slices, or placing two tasks in one slice, is not how a plan gets under the count.

## Non-goals

- Do not raise `maxLogicalDispatches`, `maxPhysicalCalls`, or the review token budgets.
- Do not change `policy/product-quality-plan.ts`, `policy/contracts/quality-validation.ts`, or `acceptance/experiment-budget.ts`.
- Do not make `check-spec` or `shell start` reject a manifest because it has six vertical or activation slices.
- Do not add a spec import syntax, a declaration schema, or a cross-file criterion reference that `check-spec` parses.
- Do not edit a host copy of the specification skill, including the fitness-app `.agents/skills/specification-workflow/SKILL.md`. Scaffold does not refresh an existing copy, and a host sentence is a separate spec.
- Do not edit `docs/handbook/host-skills.md`, `docs/adr/0001-why-why-not-multi-agent.md`, or `roles/defaults/protocol/specifier.md`.
- Do not edit `host/spec-authoring-contract.spec.mjs`.
- Do not qualify a canary, and do not pass `--skip-canary`.
- Do not split `host/skill-templates/specification-workflow/SKILL.md`.

## Owning context

agent-sdlc authoring contract in `host/skill-templates/specification-workflow`, with the cited ceiling home in `policy/README.md`.

## Touched surfaces

- host/skill-templates/specification-workflow/SKILL.md
- host/vertical-slice-budget.spec.mjs
- policy/README.md
- policy/vertical-slice-budget.spec.mjs

## Invariants and constraints

- Insert the AC-01 paragraph immediately after the paragraph in `## Task manifest` that starts with `Slice `kind` is`. Leave the earlier packing paragraph and the `## Implementation file size` section unchanged.
- The inserted skill paragraph is exactly: A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count and still own no acceptance criteria. One further vertical or activation slice belongs in a later spec file docs/specs/drafts/<later-slug>.md with sibling docs/specs/drafts/<later-slug>.tasks.json. That later file's Assumptions contain one bullet of the form Earlier spec: <repository-relative path of the earlier markdown>. Its Acceptance criteria do not copy a line from the earlier file. Do not merge slices to stay under the count. Do not place two tasks in one slice so they share its acceptance criteria. Do not raise maxLogicalDispatches. The capacity formula is in `$AGENT_SDLC_PATH/policy/README.md`. `check-spec` does not reject the extra slice.
- Insert the AC-02 bullet immediately after the per-task ceilings bullet in `policy/README.md`. The bullet is exactly: A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count. Capacity is (S + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1). additionalCandidateReviews stays 1, followUpDispatches stays 1, and maxLogicalDispatches stays 24, so five such slices need 24 and six need 28. check-spec does not enforce this count. Authorize rejects a plan whose required capacity exceeds maxLogicalDispatches. Do not raise that cap.
- `PRODUCT_QUALITY_POLICY` keeps `additionalCandidateReviews` at 1, `followUpDispatches` at 1, and `review.maxLogicalDispatches` at 24. The comment on that review field stays. `validateQualityPlan` still counts only slices whose kind is vertical or activation. `validateCanaryQualityPolicy` still fails a policy whose `maxLogicalDispatches` is greater than 24.
- `docs/adr/0001-why-why-not-multi-agent.md` stays unchanged. It does not decide this dispatch cap.
- `host/spec-authoring-contract.spec.mjs` keeps its title `@ac AC-04 @case AC-04.1 host authoring contract points at engine packing and splitting`. That test still requires `24576` in the Implementation file size section and nowhere else in the template, so the new Task manifest paragraph must not contain `24576`.
- On 2026-12-15 the skill template is 232 lines and 8524 bytes, and `policy/README.md` is 51 lines and 8776 bytes. After this change each edited file stays at or under 500 lines and 20480 bytes.

## Public contract impact

None. `check-spec` still returns ready for a manifest with six vertical slices. Authorize still rejects that manifest when the default product plan needs more than 24 logical dispatches. No host profile, HTTP, or OpenAPI field changes.

## Acceptance criteria

1. AC-01: The Task manifest section states the five-slice cap and the later-spec file shape. Given `host/skill-templates/specification-workflow/SKILL.md` after this change. Then the section that starts with `## Task manifest` contains the inserted paragraph from Invariants, including at most five slices whose kind is vertical or activation, enabling slices stay outside that count and still own no acceptance criteria, one further such slice belongs in docs/specs/drafts/<later-slug>.md with sibling docs/specs/drafts/<later-slug>.tasks.json, that later file's Assumptions contain one bullet of the form Earlier spec: <repository-relative path of the earlier markdown>, its Acceptance criteria do not copy a line from the earlier file, do not merge slices to stay under the count, do not place two tasks in one slice so they share its acceptance criteria, do not raise maxLogicalDispatches, the capacity formula is in policy/README.md, check-spec does not reject the extra slice, and that section does not contain 24576. Cases: AC-01.1: the section contains at most five slices whose kind is vertical or activation; AC-01.2: the section contains enabling slices stay outside that count and still own no acceptance criteria; AC-01.3: the section contains docs/specs/drafts/<later-slug>.md, contains Earlier spec:, and contains do not copy a line from the earlier file; AC-01.4: the section contains do not merge slices to stay under the count and do not place two tasks in one slice; AC-01.5: the section contains do not raise maxLogicalDispatches, contains policy/README.md, contains check-spec does not reject the extra slice, and does not contain 24576.
2. AC-02: The policy guide records why five slices fit and six do not. Given `policy/README.md` after this change. Then the bullet after the per-task ceilings bullet contains at most five slices whose kind is vertical or activation, enabling slices stay outside that count, capacity (S + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1), additionalCandidateReviews stays 1, followUpDispatches stays 1, maxLogicalDispatches stays 24, five such slices need 24, six need 28, check-spec does not enforce this count, authorize rejects a plan whose required capacity exceeds maxLogicalDispatches, and do not raise that cap. Cases: AC-02.1: the bullet contains at most five slices whose kind is vertical or activation and enabling slices stay outside that count; AC-02.2: the bullet contains the capacity product, stays 1 for both review factors, stays 24, five such slices need 24, and six need 28; AC-02.3: the bullet contains check-spec does not enforce this count, authorize rejects a plan whose required capacity exceeds maxLogicalDispatches, and do not raise that cap.
3. AC-03: check-spec stays ready for six counted slices, and quality validation rejects them on the default policy. Given a temporary complete draft and manifest, and `PRODUCT_QUALITY_POLICY` from `policy/product-quality-plan.ts`. Then `check-spec --json` returns ready true, and `validateQualityPlan` throws because 24 is below the required capacity. Cases: AC-03.1: `check-spec --json` on a draft whose acceptance criteria are grammatical AC-01 through AC-06, plus six vertical slices that each own one of those ids and one task whose authored paths and path prefixes are disjoint and include one `.spec.mjs` file, exits 0 with ready true, and the same call still exits 0 with ready true when one enabling slice with empty acceptance criteria is added, one vertical slice depends on it, and that vertical task depends on the enabling task; AC-03.2: `validateQualityPlan`, given `PRODUCT_QUALITY_POLICY`, `qualityPolicyHash` of that policy, one adapter from `commandRegistrationFixture`, one evidence obligation, `slices`, and no `tasks`, throws Error `quality review capacity 24 is below required 28` for six vertical slices and for six activation slices, returns for five vertical slices, returns for five vertical slices plus one enabling slice, and still throws required 28 for six vertical slices plus one enabling slice; AC-03.3: the test reads `additionalCandidateReviews`, `followUpDispatches`, and `review.maxLogicalDispatches` from `PRODUCT_QUALITY_POLICY`, those values are 1, 1, and 24, and `(5 + 1) * (1 + 1) * (1 + 1)` is 24 while `(6 + 1) * (1 + 1) * (1 + 1)` is 28.

## Failure defenses

- Raising `maxLogicalDispatches` above 24 is not a success.
- Telling authors to relabel a vertical slice as enabling so a frozen criterion escapes the count is not a success.
- Telling authors to merge slices, or to put two tasks in one slice, as the way under the count is not a success.
- Making `check-spec` return ready false only because a manifest has six vertical slices is not a success.
- Telling authors to import a declaration, or adding a parsed cross-file criterion reference, is not a success.
- Proving AC-03 only by reading the skill template or `policy/README.md` is not a success.
- Writing `24576` into the Task manifest section is not a success.
- Editing the fitness-app specification skill in this change is not a success.
- Letting either edited prose file exceed 500 lines or 20480 bytes is not a success.

## Verification plan

- `host/vertical-slice-budget.spec.mjs` proves AC-01 by reading the skill template. Each case is its own `node:test` title citing `@ac AC-01` and `@case AC-01.N`.
- `policy/vertical-slice-budget.spec.mjs` proves AC-02 by reading `policy/README.md` the same way, with `@ac AC-02` and `@case AC-02.N`.
- The same policy test proves AC-03 by behavior. AC-03.1 writes a temp goal with `completeSpecJson` from `testing/cli-test-support.ts`, using `touchedSurfaces: ['tools/agent-sdlc']`, and a temp manifest, then spawns `node cli/cli.ts check-spec --json` the way `policy/task-planner/task-readiness.spec.mjs` does. AC-03.2 calls `validateQualityPlan`, which is what `attachApprovedQualityPlan` runs when planning attaches `authorization.qualityPlan`. The test does not edit `policy/contracts/quality-validation.ts`. AC-03.3 asserts the formula from the fields on `PRODUCT_QUALITY_POLICY`. Each case is its own `node:test` title citing `@ac AC-03` and `@case AC-03.N`.
- The task command is `pnpm run test:unit`. That command also runs `host/spec-authoring-contract.spec.mjs`.
- The package done bar in `AGENTS.md` stays `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `.agents/sdlc-host.json` has `specDraftDir` `docs/specs/drafts` and does not declare `productEvidence`.
- The quality-review capacity counted at authorize is (S + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1), and S counts only slices whose kind is vertical or activation.
- A host agent is told to read this skill template before drafting. This spec does not refresh host copies that were already copied.
