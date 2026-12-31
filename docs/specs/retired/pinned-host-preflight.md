# Intent

Status: retired 2026-12-31 (implemented). This file is no longer a `check-spec` goal. This host profile declares no productEvidence, so this goal has no obligations file.

## Goal

The pinned Codex route can block a run on the host's own preflight, as the API route does. A host opts in per route. The engine then runs `verify.argv` in a hydrated and prepared disposable worktree, once on the base tree before Codex starts and once on the accepted candidate before the final review. A regression that the host preflight detects stops either route before `READY_FOR_GIT_APPROVAL`, and the failure report is kept.

Today the engine runs preflight for this route only inside the pinned sandbox. `pinnedPreflightPlan` (`workflow/pinned-preflight-plan.ts`) denies with `PINNED_PREFLIGHT_PLAN_UNAVAILABLE` when `verify.resultPath` is set, when coverage is not `all`, or when `verify.argv` does not equal one named check after `{baseSha}` is substituted on the verify side only. The snapshot has no Git metadata, the source is read-only, there is no network, and each of the two runs is capped at 30 s. A failure stores no command output. None of this comes from the Codex binary, which never launches the preflight.

### Background for the implementer

- **Reuse the API path.** `executePreflightVerifier` (`review/verifier.ts`) already runs preparation, captures the candidate inventory before and after, calls `runHostVerify`, checks the receipt, base, head and coverage, writes the failure packet and raw output artifacts, and returns the preflight binding. `hydrateWorktree`, `finalPreparationHook` and `assertPlanFrozenThenCreateWorktree` cover the worktree. `execution/preflight-repair-executor.ts` shows how to apply a candidate tree onto a detached base commit.
- **Environment.** `runHostVerify` passes `{ ...process.env, CI: 'true' }` in the options it gives `execCli`. The runner for this route must discard that `env` and build its own. `runHostVerify` and `hydrateWorktree` await `execCli`, so they accept an asynchronous runner. `runStep` in `execution/verification-preparation.ts` is synchronous. Declared prerequisites do not use `execCli`: `runIsolatedPrerequisite` spawns its own sandbox with a cleared environment and a 15 minute default timeout.
- **Profile source.** Without an explicit `verify`, `runHostVerify` reads the profile from the worktree, which the candidate may have edited. `hydrateWorktree` likewise loads the hydration plan from the worktree. This route passes both from the profile frozen before dispatch.
- **Sandbox confirmation is not reusable.** `confirmPinnedCanonicalPreflight` and `bindPinnedCanonicalPreflight` (`workflow/pinned-canonical-preflight.ts`) require the sandbox qualification event, a result with `qualificationHash` and `outputHash`, and an admission timeout of at most 30 s. A host receipt has none of these. Host mode has its own admission, binding and confirmation and calls neither function.
- **Discard.** `ownedWorktrees` (`cli/commands/discard.ts`) refuses unknown entries under `worktrees/` but already owns `worktree` and `worktrees/integration`. Using those two paths needs no change there.
- **Order of work.** Implement directly in small increments, not through an engine run. The sibling task manifest gives the order: opt-in, host commands and worktree, base gate, candidate gate, then the parity fixture and documentation. Keep `pnpm run typecheck` and the touched specs green after each one.

## Non-goals

- No repair segment. A failed host preflight ends the run. An operator-approved Codex repair is a later spec.
- No preflight command in the Codex tool loop, and no change to `run_check` or its limits.
- No change to the sandboxed checks, verification or acceptance runs, to their isolation flags, or to the 30 s cap of the sandboxed preflight.
- No change to API-route behavior, hashes or environment.
- No support for more than one task or slice, and no Git delivery or committed-tree verification on this route.
- No automatic rerun of a failed or flaky preflight.
- No containment claim for the host preflight. It is not sandboxed.

## Owning context

workflow

## Touched surfaces

- host/implementation-route-schema.ts
- host/implementation-route-capability.spec.mjs
- policy/pinned-authorization.ts
- policy/pinned-authorization-card.spec.mjs
- execution/host-command-environment.ts
- execution/host-command-environment.spec.mjs
- execution/verification-preparation.ts
- execution/prerequisite-preparation.ts
- execution/preparation-deadline.spec.mjs
- workflow/pinned-host-preflight.ts
- workflow/pinned-host-preflight.spec.mjs
- workflow/pinned-host-worktree.ts
- workflow/pinned-host-worktree.spec.mjs
- workflow/pinned-preflight.ts
- workflow/pinned-preflight-plan.ts
- workflow/pinned-codex-workflow.ts
- workflow/pinned-task-verification.ts
- workflow/hydration.ts
- cli/native-codex.ts
- cli/native-codex-host-preflight.spec.mjs
- testing/pinned-host-preflight-parity.spec.mjs
- host/pinned-host-preflight.md
- host/README.md
- cli/README.md

## Invariants and constraints

- **Opt-in.** A route in `implementationRoutes.routes[]` accepts an optional closed object `hostPreflight` with `timeoutMs` (integer, 1000 to 1800000) and `passEnv` (sorted unique variable names, at most 32, may be empty). An absent key stays absent in the parsed route, so existing capability digests do not change. Without it, the sandboxed preflight runs exactly as today.
- **Authorization.** `hostPreflight` is part of the route capability, so `capabilityDigest` and the implementation selection hash already bind it. The authorization card includes it when present, so the operator approves unsandboxed execution knowingly. A changed value after selection fails with the existing `IMPLEMENTATION_ROUTE_SELECTION_CHANGED`.
- **Frozen host configuration.** The base phase resolves `verify`, the hydration plan and `hostPreflight` from the profile at `runtime.rootDir` and records one hash of each in the base event. The candidate phase resolves them from the same place, requires equal hashes, and passes `verify` and the profile explicitly. `hydrateWorktree` gains an optional profile argument for this, and the API route keeps reading the worktree profile. A candidate edit to the host profile therefore cannot select another verify command, install command, hydration step or copy rule. A candidate that changes `verificationPreparation` is refused by the existing authorized policy hash and stored as unusable at the `preparation` stage.
- **What freezing does not cover.** The frozen commands still run candidate content: package scripts, install lifecycle scripts, build scripts and tests. That is part of the unsandboxed opt-in and is documented with it.
- **What is replaced.** In host mode the host run replaces the two sandboxed preflight runs. `verify.argv` need not be a named check, may contain `{baseSha}`, and may use `resultPath` and `reported` coverage. The profile coverage mode must still equal the authorized one. All other gates in `pinnedPreflightPlan`, the acceptance citation coverage, slice QA and the final review stay.
- **Worktrees.** The base phase uses `worktree` and the candidate phase uses `worktrees/integration` under the live run directory. Both are detached with `HEAD` at `baseCommitSha`, and the candidate tree is applied as uncommitted changes. The paths are never written to `snapshot.worktreePath` or `snapshot.integrationWorktreePath`, because the pinned nodes refuse a run that has them. Each worktree is removed when its phase settles.
- **Hydration and preparation.** Each worktree is hydrated from its own lockfile and manifests with `hydrateWorktree`, using the frozen hydration plan, then prepared through `finalPreparationHook` with the authorized policy hash and frozen selection. No dependency or `dist/` is mounted or copied from the primary checkout except the hydration copies the profile declares. `hydrateWorktree` copies those from `REPOSITORY_ROOT`, so it gains an optional source root and this route passes `runtime.rootDir`. The API route keeps the default.
- **Environment.** Hydration, preparation builds and verify receive the same constructed environment: `PATH` from the launcher, `CI=true`, `LANG=C.UTF-8`, a private empty `HOME` and `TMPDIR`, and the variables named in `passEnv`. Nothing else from `process.env` is passed. `HOME` is the only constructed variable a host may list, and listing it replaces the private home. The profile rejects `PATH`, `CI`, `LANG`, `TMPDIR`, names that start with `CODEX_` and names that end with `_API_KEY`. The launcher rejects the configured `codex.credentialEnv`. A listed variable that is unset stops the phase and is named, so a preflight cannot skip checks unnoticed. Isolated prerequisites keep their own cleared environment and receive no `passEnv` variable.
- **Limits of the scrub.** The scrub prevents accidental inheritance only. The preflight runs candidate code as the operator's user with network access, so that code can read files the user can read and may read the launcher's own environment through `/proc`. The API route carries the same exposure. The new `host/pinned-host-preflight.md` states this next to the opt-in.
- **Deadline.** One deadline covers a whole phase: worktree, hydration, preparation and verify. It is the smaller of `timeoutMs` and the time left on the registered route deadline. After the base phase, dispatch is refused when less than `timeoutMs` remains on the route deadline, so a segment is not paid for when its preflight could not finish. Host preflight time is not charged to the quality execution budget, which matches the API route.
- **Preparation deadline.** `RunPreparationInput` and `finalPreparationHook` gain an optional callback that returns the milliseconds left. Before each build and each isolated prerequisite, the step timeout becomes the smaller of its current timeout and that value, and a step with no time left fails with the existing `timeout` reason without starting. Clamping only in the host command runner is not enough, because prerequisites bypass it. Without the callback, timeouts stay as they are.
- **Process control.** Hydration and verify commands run asynchronously in their own process group. Timeout or cancellation kills the group, and the phase settles only after it exits. Preparation steps stay synchronous, are bounded by the phase deadline, and cancellation takes effect when the current step returns.
- **Base phase.** It runs after the pinned base check and before the segment lease, only when no lease exists. It uses `executePreflightVerifier` with the base tree as target and applies the same receipt and coverage rules as the candidate phase. Coverage works on an unchanged tree because `mapCandidatePackages` derives the accepted packages from the authorized workspace, not from the changed paths. A `reported` receipt passes when `candidateTreeSha` is the base tree and `validatedPackages` is empty or lists authorized packages only. A receipt without the tree, or naming a package outside the authorization, fails here as it would on the candidate.
- **Candidate phase.** It runs once per checkpoint, from the existing verifier node after slice QA passes. `executePinnedPreflight` selects host mode from the authorized capability before any sandbox logic.
- **QA handoff.** `workflow/pinned-slice-qa.ts` enters the verifier only when `preflightRunner` is a function. Host mode still requires that port and never calls it. A host route without it is denied before the segment, because the run would otherwise stop at `PINNED_PREFLIGHT_HANDOFF_PENDING` after paid work.
- **Admission.** Before the worktree is created, the phase durably stores one `TOOL_EXECUTION_REQUESTED` event with the existing kind `pinned-canonical-preflight-admission`, `mode: "host"`, the state hash, the preflight plan hash, the target tree, the coverage hash, the base event hash and the phase timeout. The host code reads this event itself and never passes it to the sandbox parser. An admission without an outcome is never rerun: the node starts no command, and `cli/continuation.ts` already reports `HALTED` for this kind, so that file does not change.
- **Success record.** A pass transitions `VERIFYING_PREFLIGHT` to itself with one `VERIFICATION_PASSED` event of the existing kind `pinned-canonical-preflight` and sets `preflightBindingArtifact`. Its payload has `mode: "host"`, `artifact`, `status: "OK"`, `targetTreeSha`, the preflight plan hash, the admission event hash and the base event hash. Continuation, `readPinnedQaForPreflight` and the transition rules read this kind unchanged. Canary qualification reads the binding.
- **Host confirmation.** Reopening runs no command. It requires exactly one success event and its admission and base events with matching hashes, the current plan hash, a binding whose status, base commit, tree and command match, and a stored result that satisfies the frozen `verify` requirements for status, canonical and head. It does not look for sandbox qualification fields.
- **Stored failures.** Failures move the run to `FAILED` with `lastError.code` `TASK_EXECUTION_FAILED` and `lastError.metadata.reason` set to `PINNED_HOST_PREFLIGHT_BASELINE_FAILED`, `PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED` or `PINNED_HOST_PREFLIGHT_UNUSABLE`. The first two mean the verify command or its receipt or coverage check failed. The third covers worktree, hydration, preparation, environment, timeout and deadline failures, with `metadata.phase` (`base` or `candidate`) and `metadata.stage`. When the verifier produced them, metadata carries the failure packet and raw output artifact hashes.
- **Redaction.** Stored output passes the existing sanitizer, and the exact value of each `passEnv` variable of 8 or more characters is replaced before anything is stored. Shorter values are not replaced, because replacing a value such as `1` or `5432` would corrupt the report. The documentation tells hosts not to pass a secret shorter than 8 characters.
- **Ceilings.** Every new or edited file stays at most 500 lines and 20480 bytes. `workflow/pinned-slice-qa.ts` (19471 bytes), `cli/shell-driver.ts` (498 lines) and `cli/human-result.ts` (485 lines) are close to a ceiling and are not edited. `host/implementation-routes.md` is already over it at 21247 bytes, so the documentation goes in a new file linked from `host/README.md` (19714 bytes) and `cli/README.md` (19308 bytes).

## Public contract impact

The host profile gains the optional `hostPreflight` object on an implementation route, with no schema version change. The authorization card gains the same optional object. Three stored failure reasons are added. `createNativeCodexCli` takes no new option and supplies the host command runner itself. `hydrateWorktree` and the preparation inputs gain optional arguments with unchanged defaults. An embedding that omits the host runner or `preflightRunner` while the route declares `hostPreflight` is denied before the segment. Routes without `hostPreflight` keep their digests, events and behavior.

## Acceptance criteria

1. AC-01: A host opts in per route and the opt-in is authorized. Given a route capability with `hostPreflight`. Then the parsed capability and the authorization card both carry it. Cases: AC-01.1: a route without the key keeps its pre-change capability digest and has no key on the card; AC-01.2: a `timeoutMs` outside the range, an unknown key, or an unsorted or duplicate name is rejected; AC-01.3: `PATH`, `CI`, `LANG`, `TMPDIR`, a name starting with `CODEX_` and a name ending with `_API_KEY` are each rejected, and `HOME` is accepted; AC-01.4: a value changed after selection fails with `IMPLEMENTATION_ROUTE_SELECTION_CHANGED`.
2. AC-02: Host commands receive only the constructed environment. Given a launcher environment that holds a credential and an unlisted variable. Then hydration, preparation build and verify commands see neither. Cases: AC-02.1: a listed variable reaches those three stages and does not reach an isolated prerequisite; AC-02.2: a listed but unset variable stores `PINNED_HOST_PREFLIGHT_UNUSABLE` with its name and starts no command; AC-02.3: listing the configured `codex.credentialEnv` is rejected by the launcher; AC-02.4: a listed value of 8 characters printed by the command is absent from every stored artifact and event; AC-02.5: a listed value of 7 characters is stored unchanged.
3. AC-03: The preflight runs in a fresh hydrated and prepared worktree. Given a candidate and a primary checkout whose built `dist/` is stale. Then verify sees `dist/` built from the candidate. Cases: AC-03.1: `HEAD` equals the authorized base and the worktree tree equals the candidate tree; AC-03.2: a failed install or preparation step stores `PINNED_HOST_PREFLIGHT_UNUSABLE` with its stage and never starts verify; AC-03.3: the worktree is removed after a pass, a failure and a timeout, and the snapshot worktree paths stay null; AC-03.4: `shell discard` removes a worktree left by an interrupted phase; AC-03.5: a build and an isolated prerequisite each get at most the time left on the phase deadline, and none starts when no time is left; AC-03.6: without the callback both keep their current timeouts.
4. AC-04: The base tree must pass before Codex starts. Given a host preflight that fails on the base tree. Then the run is `FAILED` with `PINNED_HOST_PREFLIGHT_BASELINE_FAILED` and no segment opens. Cases: AC-04.1: a passing base run records the verify, hydration and `hostPreflight` hashes and dispatches one segment; AC-04.2: when less than `timeoutMs` remains on the route deadline after the base run, no segment opens; AC-04.3: a route that declares `hostPreflight` without a host runner or without `preflightRunner` is denied and no segment opens; AC-04.4: a `reported` receipt for the base tree passes with authorized packages and with an empty list; AC-04.5: a `reported` receipt that omits the tree or names an unauthorized package fails.
5. AC-05: The candidate must pass the frozen host preflight before final review. Given a candidate that passed slice QA. Then a passing receipt stores one canonical binding for that tree and the shell reaches `READY_FOR_GIT_APPROVAL` after the final review. Cases: AC-05.1: a receipt with another base, head, status or uncovered package stores `PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED`; AC-05.2: a candidate that edits `verify`, `hydration.installArgv`, a hydration step or a copy rule in the host profile still runs the frozen configuration; AC-05.3: a preflight that modifies candidate source fails; AC-05.4: an argv with `{baseSha}` that matches no named check, and one that runs longer than 30 s, both complete; AC-05.5: the sandboxed `preflightRunner` is never called in host mode.
6. AC-06: A failed host preflight is diagnosable and is not rerun. Given a verify command that exits non-zero on the candidate. Then the run is `FAILED` with `PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED` and its metadata resolves to the stored failure packet and output. Cases: AC-06.1: a timeout kills the command and its child processes and stores `PINNED_HOST_PREFLIGHT_UNUSABLE`; AC-06.2: reopening after a pass confirms the host binding without sandbox qualification evidence, and reopening after a pass or a failure starts no command; AC-06.3: an admitted run that lost its outcome reports `HALTED` and starts no command, including with a `timeoutMs` above 30000; AC-06.4: a changed base event, admission event or stored result denies confirmation.
7. AC-07: Both routes block the same regression. Given a two-package fixture where the candidate passes its own package checks and breaks a consumer that reads its built output. Then the API route and the Codex route both stop before `READY_FOR_GIT_APPROVAL`. Cases: AC-07.1: the same fixture without the break reaches `READY_FOR_GIT_APPROVAL` on both routes; AC-07.2: without `hostPreflight` the Codex route keeps the sandboxed preflight and its two runs.

## Failure defenses

- A missing runner, variable, base event or frozen hash denies. There is no fallback from host mode to the sandboxed preflight or the reverse.
- A leftover worktree at either path is reused by nothing. It is removed only when Git lists it at that exact path for this repository, otherwise the phase stops.
- Worktree removal failure does not change a recorded outcome. It is reported, and `shell discard` retries it.
- A preflight that selects affected packages by diff against the base may do almost nothing on the base tree. The base pass then proves little beyond a working command, environment and receipt. The documentation says so.
- An external service that changes between the base and candidate runs can still cause a false failure. The base run narrows the cause and does not remove flakiness.

## Verification plan

- AC-01 uses `host/implementation-route-capability.spec.mjs` and `policy/pinned-authorization-card.spec.mjs`.
- AC-02 uses `execution/host-command-environment.spec.mjs` with a child process that prints its environment, `cli/native-codex-host-preflight.spec.mjs` for the launcher rejection, and `workflow/pinned-host-preflight.spec.mjs` for stored artifacts.
- AC-03 uses `workflow/pinned-host-worktree.spec.mjs` against a temporary Git repository. AC-03.5 and AC-03.6 use `execution/preparation-deadline.spec.mjs`.
- AC-04 to AC-06 use `workflow/pinned-host-preflight.spec.mjs` with a scripted host runner and an injected loss at the command-returned boundary. AC-06.1 uses a real process that starts a child.
- AC-07 uses `testing/pinned-host-preflight-parity.spec.mjs` with synthetic implementers and critics, offline. It makes no model call.
- The final check is `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.
- The opt-in native rehearsal in `host/implementation-routes.md` is rerun on a qualified machine. A live run needs separate operator authorization and is not required for completion.

## Unresolved questions

_None_

## Assumptions

- The registered route deadline, bounded by the authorization expiry, is long enough for two host preflights and one segment. AC-04.2 stops the run when it is not.
- A private `HOME` hides the user's pnpm store and registry configuration. A host that needs them lists `HOME` or the relevant variables in `passEnv`.
- Decided: opt-in sits on the route capability because its digest is already authorized.
- Decided: a failed host preflight ends in `FAILED`, matching the other pinned check failures, and not in the API route's repair offer.
- Decided: the host mode runs the candidate preflight once. The sandboxed mode keeps its qualification and canonical runs.
