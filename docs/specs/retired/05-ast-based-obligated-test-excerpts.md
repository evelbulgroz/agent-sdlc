# Intent

Status: retired 2026-12-12 (implemented on `1ba5324`). This file is no longer a `check-spec` goal.

## Goal

Use the TypeScript syntax tree to locate obligated test callbacks and extract their source accurately. Valid callbacks with destructured parameters, including Playwright callbacks such as `async ({ page }) => { ... }`, must not be mistaken for malformed or truncated callback bodies.

## Non-goals

- Changing which test titles satisfy an obligation or the requirement for an assertion.
- Weakening evidence source identity, citation grounding, or prompt byte limits.
- Adding a new parser dependency; reuse the repository's TypeScript dependency.
- Changing the existing QA-excerpt content-selection rules beyond correct callback boundaries.

## Owning context

@evelbulgroz/agent-sdlc

## Touched surfaces

- review/obligation-case-excerpt.ts
- review/obligation-case-excerpt-ast.spec.mjs

## Invariants and constraints

- Parse the whole source with the existing TypeScript compiler API, selecting TSX for `.tsx` and TS otherwise. Any syntax diagnostic fails all requested cases closed. Identify the callback as the actual arrow or function-expression argument of the test call; do not identify it by scanning for the first brace.
- Preserve the call shapes and static title resolution of `staticTestTitles`: bare `it`/`test`, `.only`, `.skip`, `.concurrent`, `.each(...)`, and the call following tagged-template `.each`; retain supported constant title concatenation and interpolation. Dynamic or unresolved titles remain unsatisfied. Do not interpret member calls unrelated to those shapes as tests.
- `excerptObligatedCases` continues to return `{ text, missingCaseIds }`. For a selected callback, `text` includes the rendered static title, callback parameters, arrow or function syntax, complete body and closing call; it does not include an adjacent test. Parameter destructuring remains in the returned text and is never treated as the body. A block body ends at its AST closing brace; an expression body ends at its AST expression boundary. Assertions must occur in the selected callback body, not merely in its parameters or a neighboring test.
- Keep case and criterion identity derived from static test titles; unresolved or dynamic titles do not satisfy obligations.
- Preserve the existing `expect`/`assert` requirement, missing-case result, deterministic excerpt ordering, and byte ceilings.
- Parse failures and unsupported callback forms fail closed; they never produce a successful excerpt or discharge an obligation.
- Do not copy entire source files into prompts as a fallback.

## Public contract impact

None. The excerpt API and evidence decision remain unchanged; valid callback syntax is extracted correctly, while unsupported or invalid source remains unsatisfied evidence.

## Acceptance criteria

1. AC-01: Destructured arrow callbacks are excerpted as complete callbacks. Given a static test title citing `@case AC-01.1` and a valid `async ({ page }) => { ... }` callback containing setup and an assertion followed by a neighboring test. Then `text` contains `async ({ page }) =>`, the setup, assertion and closing call, but not the neighboring test, and `missingCaseIds` is empty. Cases: AC-01.1: the Playwright-style callback is recognized; AC-01.2: Given an outer test whose callback contains a nested callback and an assertion after it. Then `text` includes the nested callback and the later outer assertion, without including the neighboring test.
2. AC-02: Equivalent supported callback forms retain their source boundaries. Given a static obligated test using a function-expression callback or an arrow callback with nested blocks and braces in a string. Then the excerpt contains the complete selected test callback and no neighboring test callback. Cases: AC-02.1: the function-expression callback is selected; AC-02.2: nested blocks and string braces do not truncate or extend the excerpt.
3. AC-03: Invalid or unsupported source cannot satisfy an obligation. Given requested case IDs and source that cannot be parsed into an unambiguous supported test callback. Then the result contains no excerpt for those cases and reports them as missing. Cases: AC-03.1: a syntax error leaves the requested case unsatisfied; AC-03.2: an unresolved dynamic title does not satisfy the requested case.

## Failure defenses

- Treating a destructured callback parameter as the callback body is not a success.
- Returning neighboring tests or source after the selected callback is not a success.
- Braces inside strings, comments, templates, or nested callbacks must not change callback boundaries.
- Returning an excerpt for an unresolved title or source with parser errors is not a success.
- Exceeding existing prompt excerpt byte limits or dropping the assertion requirement is not a success.

## Verification plan

- Add focused cases in a separate `review/obligation-case-excerpt-ast.spec.mjs` for destructured async parameters, normal functions, nested callbacks, strings/comments with braces, unresolved titles, and parse failures.
- Cover `.only`, `.skip`, `.concurrent`, `.each(...)`, tagged-template `.each`, constant titles, expression bodies and an assertion appearing only in parameters or a neighboring test. Preserve the ready QA spec's callback reservation, assertion and byte-limit rules.
- Keep the existing `review/obligated-callback-excerpt.spec.mjs` and QA grounding tests passing unchanged unless a focused regression requires an additive assertion.
- Each new test title cites its exact `@ac AC-NN @case AC-NN.N` and contains an assertion.
- Run `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- Keep every touched file within the repository's 500-line and 20,480-byte ceilings.
- This single-package draft derives one task from its two named files; no task manifest or product-obligations file is needed for this host.

## Unresolved questions

_None_

## Assumptions

- The existing TypeScript dependency is sufficient to parse the TypeScript and TSX test sources used by the excerpt workflow.
- The retired spec `docs/specs/retired/qa-excerpt-grounds-the-citation.md` owns callback reservation and QA grounding behavior; this draft adds syntax-correct callback-boundary extraction without re-specifying those rules.
