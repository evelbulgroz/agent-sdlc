# Intent

Status: retired 2026-12-13 (implemented on `3c2e831`, with governor policy on `b5fd76b`). This file is no longer a `check-spec` goal.

## Goal

A quality packet can carry one implementation file that already meets the 20480-byte and 500-line navigability ceiling, plus the obligated excerpts and a passing receipt, and the spec, plan, and QA critic prompts built from that packet reach the model. The temporary ceilings live in one module, `policy/review-input-budget.ts`. The retrieval schema, the product quality policy, the plan-document cap, the assembled-prompt cap, the critic token clamp, the canary quality-policy check, and the specifier, reviewer, and critic-reviewer prompt token ceilings read that module. A policy that still says 24576 packet bytes is rejected. These numbers are the temporary budget until a later spec changes that one module.

## Non-goals

- Do not change `IMPLEMENTATION_FILE_CEILING` in `cli/commands/maintenance.ts`. It stays 24576.
- Do not change `NAVIGABILITY_LINE_CEILING` or `NAVIGABILITY_BYTE_CEILING`. They stay 500 and 20480.
- Do not change `SPEC_PACKING_TARGET_BYTES`. It stays 20480.
- Do not change `DEFAULT_MAX_BYTES` and do not edit `review/excerpt-extractor.ts`.
- Do not change the implementer `maxPromptTokens` of 968000, the quality-policy `review.maxInputTokens` of 768000, `execution.maxInvocations` of 48, or `execution.maxTotalDurationMs` of 1800000.
- Do not change `followUpDispatches`, `additionalCandidateReviews`, repair budgets, git-approval flags, or `policy.highRiskPaths`.
- Do not edit `host/skill-templates/specification-workflow/SKILL.md` or `roles/defaults/protocol/specifier.md`.
- Do not requalify the canary and do not edit a canary qualification file.
- Do not edit a caller-supplied packet fixture that passes `maxPacketBytes` 24576 into the packer. Those tests keep proving that supplied cap.
- Do not start or resume a fitness-app run.

## Owning context

`@evelbulgroz/agent-sdlc`

## Touched surfaces

- policy/review-input-budget.ts
- policy/review-input-budget.spec.mjs
- policy/contracts/quality-primitives.ts
- policy/product-quality-plan.ts
- policy/contracts/quality-schema.spec.mjs
- policy/quality-planning.spec.mjs
- policy/contracts/runtime-vocabulary.spec.mjs
- policy/contracts/run-authorization-schema.spec.mjs
- review/critic-prompt.ts
- review/critic-prompt.spec.mjs
- review/critic-review.ts
- review/critic-input-packing.ts
- review/critic-input-packing.spec.mjs
- review/qa-prompt-budget.spec.mjs
- review/spec-prompt-budget.spec.mjs
- review/quality-evidence-packing.spec.mjs
- acceptance/experiment-budget.ts
- acceptance/experiment-config.ts
- acceptance/experiment-budget.spec.mjs
- testing/quality-test-support.ts
- host/evidence-port-fixture.ts
- cli/commands/check-spec.spec.mjs
- cli/spec-prompt-budget.spec.mjs
- cli/quality-status.spec.mjs
- workflow/spec-prompt-patch.spec.mjs
- workflow/nodes/planning.spec.mjs
- workflow/preflight-gate.spec.mjs
- workflow/preflight-invalidated-final.spec.mjs
- roles/defaults/roles/critic-reviewer.json
- roles/defaults/roles/specifier.json
- roles/defaults/roles/reviewer.json

## Invariants and constraints

- `policy/review-input-budget.ts` is a leaf. It exports `PACKET_MAX_BYTES`, `PACKET_MAX_LINES`, `CANDIDATE_MAX_BYTES`, `CANDIDATE_MAX_LINES`, `PROMPT_MAX_BYTES`, `PROMPT_MAX_LINES`, `CRITIC_MAX_PROMPT_TOKENS`, `PLAN_DOCUMENT_MAX_BYTES`, `SPECIFIER_MAX_PROMPT_TOKENS`, and `REVIEWER_MAX_PROMPT_TOKENS`. It imports nothing from `review/`.
- The wire tasks create that module at the previous numbers: packet 24576 bytes and 1000 lines, candidate 49152 bytes and 2000 lines, prompt 24576 bytes and 1000 lines, critic tokens 32000, plan document 20480 bytes, specifier tokens 12000, and reviewer tokens 12000. Only `raise-budget` writes the temporary numbers.
- The temporary numbers are packet 65536 bytes and 2000 lines, candidate 131072 bytes and 4000 lines, prompt 81920 bytes and 2000 lines, critic tokens 98304, plan document 65536 bytes, specifier tokens 32768, and reviewer tokens 32768.
- `RetrievalPolicySchema` uses `z.literal` of the four retrieval constants. `PRODUCT_QUALITY_POLICY` uses the same four. `validateCanaryQualityPolicy` compares retrieval to those four constants and still rejects every other value.
- `review/critic-prompt.ts` keeps the export names `SPEC_PROMPT_MAX_BYTES` and `SPEC_PROMPT_MAX_LINES` and sets them from `PROMPT_MAX_BYTES` and `PROMPT_MAX_LINES`. The assembled-prompt error names those ceilings. It no longer hardcodes `24KB` or `1,000 lines`.
- `review/critic-input-packing.ts` re-exports `PLAN_DOCUMENT_MAX_BYTES` from the leaf module. `SPEC_PACKING_TARGET_BYTES` stays a local 20480. `packPlanDocument` applies that plan ceiling only when `schemaVersion` is `2.0.0`. Any other schema version still returns the packed document when it is over the ceiling.
- `review/critic-review.ts` clamps with `Math.min` of the requested `maxPromptTokens` and `CRITIC_MAX_PROMPT_TOKENS`, and uses `CRITIC_MAX_PROMPT_TOKENS` when the request omits `maxPromptTokens`.
- Prepare tasks run before the wire that changes schema text or prompt behavior. They retie existing overflow fixtures to the exported constants: a document, goal, summary, or callback that must overflow uses the current ceiling, and assertions read `metadata.maxBytes`, `metadata.maxLines`, or the constant. The source match for the retrieval literal accepts `z.literal(24_576)` or `z.literal(PACKET_MAX_BYTES)`.
- The fixtures that call `QualityPolicySchema.parse`, `qualityPolicyHash`, or `validateRuntimeState` import the retrieval constants. That set is `policy/contracts/quality-schema.spec.mjs`, `policy/quality-planning.spec.mjs`, `policy/contracts/runtime-vocabulary.spec.mjs`, `policy/contracts/run-authorization-schema.spec.mjs`, `testing/quality-test-support.ts`, `host/evidence-port-fixture.ts`, `cli/quality-status.spec.mjs`, `workflow/preflight-gate.spec.mjs`, and `workflow/preflight-invalidated-final.spec.mjs`. `acceptance/experiment-budget.ts`, `acceptance/experiment-config.ts`, and the success object in `acceptance/experiment-budget.spec.mjs` import them too.
- `workflow/preflight-gate.spec.mjs` is 20457 bytes and 440 lines before this change. `cli/quality-status.spec.mjs` is 18761 bytes and 485 lines. Every authored file stays at or under 500 lines and 20480 bytes.
- Role JSON cannot import TypeScript. `wire-roles` writes critic-reviewer `maxPromptTokens` 98304, specifier 32768, and reviewer 32768. 98304 is below the dispatch ceiling 120000 and below the 100000 cap in `buildExperiment`.
- A missing or symlinked implementation file still fails with `Case source is unavailable`. The packer still uses a caller-supplied retrieval object when the caller passes one.

## Public contract impact

`QualityPolicySchema` rejects a stored or submitted policy whose retrieval is still 24576, 1000, 49152, and 2000. `boundedPlanningHash` changes because `policy/contracts/quality-primitives.ts` is on the planning-file list. Critic, specifier, and reviewer `requestedLimits.maxPromptTokens` change. Packet fields, reason strings, and the git-approval halt stay as they are.

## Acceptance criteria

1. AC-01: The leaf module is the only temporary budget and the schema accepts it. Given `policy/review-input-budget.ts` after `raise-budget`. Then the ten exports equal the temporary numbers, `RetrievalPolicySchema` accepts those four retrieval numbers, and `QualityPolicySchema` rejects packet bytes 24576. Cases: AC-01.1: the ten exports equal 65536, 2000, 131072, 4000, 81920, 2000, 98304, 65536, 32768, and 32768, and a retrieval object of the four retrieval constants parses; AC-01.2: `QualityPolicySchema.safeParse` of the product policy shape with `maxPacketBytes` 24576 is unsuccessful; AC-01.3: `PRODUCT_QUALITY_POLICY` retrieval equals the four retrieval constants, `review.maxInputTokens` is 768000, `execution.maxInvocations` is 48, `execution.maxTotalDurationMs` is 1800000, `followUpDispatches` is 1, and `additionalCandidateReviews` is 1.
2. AC-02: A navigability-max implementation file fits the production packet and the QA prompt. Given one implementation file of 20480 bytes and 500 newline bytes, using no quote, backslash, or control byte other than newline, six obligated cases whose combined raw source is 4376 bytes, and one passing receipt. Then the production policy packs that file whole and the QA prompt built from that packet stays inside the prompt ceilings. Cases: AC-02.1: packet status is complete, the implementation content equals the file, and `byteCount` is at most `PACKET_MAX_BYTES`; AC-02.2: `buildPhasePrompt` for phase `qa`, with `testOutput` set to that packet text and the repository QA rubric, returns a prompt whose UTF-8 length is at most `PROMPT_MAX_BYTES`, whose split line count is at most `PROMPT_MAX_LINES`, and whose `estimateCriticPromptTokens` value is at most `CRITIC_MAX_PROMPT_TOKENS`.
3. AC-03: One byte over each ceiling still fails closed. Given the temporary ceilings. Then the existing failure codes and reason text report the new ceiling. Cases: AC-03.1: an implementation file of `PACKET_MAX_BYTES + 1` bytes and a passing receipt yields status `insufficient_evidence` and reason `Implementation source exceeds the packet: review/page.tsx is 65537 bytes and 65536 bytes remain`; AC-03.2: `buildPhasePrompt` for phase `spec`, passing a non-empty rubric string, no acceptance criteria, no touched files, no test excerpts, and no obligations binding, with `documentText` made only of ASCII `x` and sized so the assembled prompt is `PROMPT_MAX_BYTES + 1` UTF-8 bytes, throws `INPUT_OVERSIZED` and `metadata.byteCount` is `PROMPT_MAX_BYTES + 1`; AC-03.3: `packPlanDocument` of a plan whose `schemaVersion` is `2.0.0`, sized one byte over `PLAN_DOCUMENT_MAX_BYTES`, throws `INVALID_CONTRACT` and the message contains the decimal plan ceiling.
4. AC-04: Role prompt ceilings and the canary check use the same temporary budget. Given the three role files and `validateCanaryQualityPolicy` after this change. Then the role caps match the leaf constants and a policy still saying 24576 is rejected. Cases: AC-04.1: `roles/defaults/roles/critic-reviewer.json` `maxPromptTokens` is 98304, specifier and reviewer are 32768, and each equals the matching leaf constant; AC-04.2: `validateCanaryQualityPolicy(buildQualityPolicy())` is true, and the same function throws for `maxPacketBytes` 24576 and for `PACKET_MAX_BYTES + 1`; AC-04.3: `review/critic-review.ts` names `CRITIC_MAX_PROMPT_TOKENS` in the clamp and does not contain the digits 32000, and a dispatch inventory entry with `maxPromptTokens` 120001 is still rejected.
5. AC-05: The navigability and file-reservation ceilings stay. Given the unchanged ceiling modules after this change. Then each named value is the previous ceiling. Cases: AC-05.1: `IMPLEMENTATION_FILE_CEILING` is 24576, `SPEC_PACKING_TARGET_BYTES` is 20480, `DEFAULT_MAX_BYTES` is 24576, `NAVIGABILITY_LINE_CEILING` is 500, `NAVIGABILITY_BYTE_CEILING` is 20480, and implementer `maxPromptTokens` is 968000; AC-05.2: the specification skill size section still contains 24576, and `review/excerpt-extractor.ts` is not an authored path of any task.

## Failure defenses

- `QualityPolicySchema.parse` throws for packet bytes 24576, including a budget row reloaded by `initializeBudget`.
- A missing file and a symlink still produce `Case source is unavailable`.
- `validateCanaryQualityPolicy` rejects a retrieval value that is not the leaf constant, including a value above it.
- The dispatch inventory still rejects `maxPromptTokens` 120001.
- `buildPhasePrompt` still throws `INPUT_OVERSIZED` before a model call when the assembled prompt is over the exported byte or line ceiling. A reserved-callback summary may be shrunk before that check. AC-03.2 does not use that path.
- `packPlanDocument` still throws `INVALID_CONTRACT` when a schema `2.0.0` plan is over the exported plan ceiling and does not mutate the plan. Any other schema version still returns an oversized packed document.
- Every authored file stays at or under 500 lines and 20480 bytes. `workflow/preflight-gate.spec.mjs` starts at 20457 bytes, and `cli/quality-status.spec.mjs` starts at 485 lines.

## Verification plan

- `policy/review-input-budget.spec.mjs` cites `@ac AC-01` with one test each for `@case AC-01.1`, `@case AC-01.2`, and `@case AC-01.3`, and the same one-test-per-case shape for AC-02, AC-03, AC-04, and AC-05.
- Prepare tasks keep `pnpm run test:unit` green while the leaf constants still hold the previous numbers. They do not add an `AC-NN` id.
- Each task command is `pnpm run test:unit`.
- Package done bar after implementation: `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Check this spec with `pnpm run sdlc -- check-spec --goal-file docs/specs/retired/03-temporary-critic-input-budget.md --task-plan-file docs/specs/retired/03-temporary-critic-input-budget.tasks.json --json` before `shell start`.

## Unresolved questions

_None_

## Assumptions

- No non-test touched surface is between 20481 and 24576 bytes. Measured on 2026-12-13, `review/critic-prompt.ts` is 15754 bytes and 453 lines, `review/critic-review.ts` is 17747 bytes and 473 lines, and `policy/product-quality-plan.ts` is 13494 bytes and 316 lines. This spec does not split those files.
- The host profile does not declare `productEvidence`, so this draft has no obligations file.
- Editing `policy/contracts/quality-primitives.ts` changes `boundedPlanningHash`. Host canary qualification becomes stale. This spec does not requalify it.
- The critic tokenizer stays `conservative-unicode-bytes` with a one-byte floor. An 81920-byte prompt plus the 64-token envelope stays under 98304 tokens.
- The plan-document ceiling stays on schema `2.0.0` only. An oversized schema `1.0.0` plan still packs, as `review/critic-input-packing.spec.mjs` already asserts. This draft does not extend that ceiling to every plan shape.
- AC-03.2 keeps the overflow in spec-phase `documentText`. The QA reserved-callback path can shrink `specSummary` under the ceiling, so that path is not the oversized oracle.
- No ADR is offered.
