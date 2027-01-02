# Intent

Status: drafted 2027-01-02, not started.

`@evelbulgroz/model-usage-govenor` `1.5.0` adds automated vendor change detection: `executeOperation` returns a read-only `vendorAdvisory` (`VendorAdvisory`, schema `1.0.0`), the root package exports `assessVendorFreshness()` for zero-network preflight inspection, opt-in staleness/corrupt-state enforcement throws `ERR_VENDOR_AUDIT_BLOCKING`, and opt-in drift/staleness route filtering records `vendor_drift_blocked` / `vendor_audit_stale_blocked` in `ERR_ALL_ALLOWED_ROUTES_EXHAUSTED` metadata (`routesEliminated`).

`@evelbulgroz/agent-sdlc` still pins `1.4.0` (with `.agents/model-usage-policy.json` matching `1.4.0`'s bundled policy, enforced by `adapters/model-governor.spec.mjs:23-41`) and drops or misclassifies these signals:

- `RepositoryModelGovernor.execute()` (`adapters/model-governor.ts:201-255`) drops `result.vendorAdvisory`; `mapGovernorError()` (`adapters/model-governor.ts:276-333`) collapses `ERR_VENDOR_AUDIT_BLOCKING` into `GOVERNOR_UNAVAILABLE` and forwards `metadata` without a key allowlist; and `RepositoryModelGovernor` does not resolve `stateRoot` from `rootDir`/`env` for `assessVendorFreshness()`.
- `isInfrastructureContinuation()` (`cli/continuation.ts:36-56`) classifies `GOVERNOR_UNAVAILABLE` (`executionProvenFalse`) and all `GOVERNOR_ROUTES_EXHAUSTED` halts as `INFRASTRUCTURE_RETRY`, so `shell watch` mechanically retries deterministic vendor blocks. Because `cli/commands/resume.ts:455-465` already continues a `BLOCKED` run when `!isInfrastructureContinuation(state)` and `!isRunDeadlineHalt(state)`, halting `shell watch` still allows explicit `resume` once the audit state is cleared.
- `MinimalExecutor` (`execution/minimal-executor.ts:183-190`) and `TaskExecutor` (`execution/task-executor.ts:446-455`) wrap governor errors into `TASK_EXECUTION_FAILED` without metadata, causing `workflow/nodes/execute-tasks.ts:359-374` to transition to `FAILED` instead of `BLOCKED` via `blockForGovernorError()` (`execute-tasks.ts:260-264`) and blocking plain `resume --run <id>`.
- `CriticReviewAdapter.executeReview()` (`review/critic-review.ts:378-387`) already rethrows `SdlcError`, but omits `result.vendorAdvisory` from `CriticReviewExecutionResult` and does not guard raw `ERR_VENDOR_AUDIT_BLOCKING`; `deferUnavailableCritic()` (`workflow/node-helpers.ts:321-350`) defers all `GOVERNOR_ROUTES_EXHAUSTED` without checking `routesEliminated`; and checkpointed QA (`review/qa-resources.ts:132-146`, `workflow/nodes/review-qa.ts:322-333`) debits worst-case QA budget, wraps pre-dispatch missing-ledger blocks into `STORE_RECONCILIATION_FAILED`, and routes them into `blockQualityCheckpoint()` (`QUALITY_REVIEW_BLOCKED`) instead of `blockForGovernorError()`.
- `cli/status-projection.ts:108-145` enforces exact `projectionHash` equality on `status.json`, and `persistence/model-operation-records.ts:328-388` hardcodes `FALSE_ECONOMY_DETECTED`. Attaching live read-only `assessVendorFreshness()` centrally at CLI command dispatch (`cli/commands/index.ts` via `cli/vendor-advisory-surface.ts`) surfaces scheduled and passive drift without SQLite changes, `PROJECTION_DRIFT`, or violating `cli/shell-driver.ts`'s governor-free boundary.
- `cli/status-projection.ts` (488 lines / 20,478 bytes), `cli/shell-driver.ts` (498 lines), `cli/human-result.ts` (485 lines), `cli/commands/resume.ts` (485 lines), and `review/critic-review.ts` (497 lines) sit near the 500-line / 20,480-byte ceilings, so advisory evaluation, `vendor status` / `shell vendor-status`, and formatting live in `cli/vendor-advisory-surface.ts`.

## Goal

Upgrade `@evelbulgroz/model-usage-govenor` to `1.5.0` (syncing `.agents/model-usage-policy.json`), preserve `VendorAdvisory` and map vendor audit/drift blockages into a non-retryable `BLOCKED` halt (`GOVERNOR_VENDOR_BLOCKED` and vendor-only `GOVERNOR_ROUTES_EXHAUSTED`) across role, implementer, and critic/QA paths, and surface live read-only vendor state and remediation across operator-shell commands, `host check`, `vendor status` / `shell vendor-status`, and `agent-review`, without mutating `status.json`'s `projectionHash` or adding network I/O.

## Non-goals

- Do not run active vendor network audits (`audit:vendors` or `--smoke`) from `agent-sdlc`.
- Do not create, modify, or lock `vendor-audit.json`, `vendor-audit-config.json`, or `vendor-schedule.json` from `agent-sdlc`.
- Do not embed wall-clock `vendorAdvisory` inside `status.json`'s hashed payload (`buildStatusDocument` / `projectionHash`), change `status.json` schema version, or add SQLite migrations.
- Do not turn non-blocking `vendorAdvisory` findings or read-only brief checks (`shell start` without `--response-file`) into new `agent-sdlc`-owned execution blocks beyond what the governor enforces.
- Do not add governor calls to `check-spec` or `cli/shell-driver.ts`, and do not modify `shell check-run` (covered by `08-check-run-inherited-tree-and-sandbox-probe.md`).
- Do not emit mid-run `stderr` notices from `adapters/model-governor.ts` via `cli/progress.ts`; surface advisories on command responses, human output, and halt banners only.
- Do not add new `CONTINUATION_REASONS` values or include prompts, credentials, API keys, or raw HTTP headers in any advisory or error metadata.

## Owning context

agent-sdlc `adapters`, `policy`, `execution`, `cli`, `workflow`, `roles`, `review`, `host`.

## Touched surfaces

- package.json
- pnpm-lock.yaml
- .agents/model-usage-policy.json
- adapters/model-governor.ts
- adapters/model-governor.spec.mjs
- adapters/README.md
- policy/errors.ts
- policy/reliability/failure-classification.ts
- policy/README.md
- execution/minimal-executor.ts
- execution/minimal-executor-types.ts
- execution/minimal-executor.spec.mjs
- execution/task-executor.ts
- cli/continuation.ts
- cli/continuation.spec.mjs
- cli/vendor-advisory-surface.ts
- cli/vendor-advisory-surface.spec.mjs
- cli/arguments.ts
- cli/commands/index.ts
- cli/commands/host-check.ts
- cli/commands/host-check.spec.mjs
- cli/human-result.ts
- cli/cli.ts
- cli/native-codex.ts
- cli/README.md
- roles/role-executor.ts
- workflow/node-helpers.ts
- workflow/node-helpers.spec.mjs
- workflow/nodes/review-qa.ts
- review/qa-resources.ts
- review/critic-review.ts
- review/agent-review.ts
- review/agent-review.spec.mjs
- testing/fake-model-governor.ts
- host/skill-templates/agent-sdlc-shell/SKILL.md

## Invariants and constraints

- Exclusive adapter boundary: `assessVendorFreshness`, `executeOperation`, and `assessReservation` are called only via `RepositoryModelGovernor`. `createNativeCodexCli` passes its explicit `stateRoot`, `policyPath`, and `localPolicyPath: null` / `machineLocalPolicyPath: null` through the same adapter.
- State-root alignment: when `executeOptions.stateRoot` is unset, `RepositoryModelGovernor.assessVendorFreshness()` resolves `stateRoot` via `loadPolicy.resolveDefaultStateRoot(rootDir, env)` so `--root <dir>` inspects the target repo rather than `process.cwd()` unless `MODEL_USAGE_STATE_DIR` is set.
- Zero network I/O and zero writes to vendor-audit state files from any `agent-sdlc` command.
- Read-only resilience: malformed `vendor-audit-config.json`, `vendor-audit.json`, or `vendor-schedule.json` must never break `status`, `shell status`, `host check`, `vendor status`, `shell vendor-status`, `reconcile()`, `reliability replay`, or completed-operation replay; read-only surfaces return a `VendorAdvisory` (`severity: 'blocking'`, `kind: 'audit_config_invalid'` or `'audit_state_corrupt'`, actionable `remediation`).
- Offline test isolation: when an injected governor has `synthetic === true` without `assessVendorFreshness`, `vendorAdvisory` is omitted and zero vendor-state disk reads occur; `host-check.spec.mjs` must not depend on ambient host audit files.
- `GOVERNOR_VENDOR_BLOCKED` is in `SDLC_ERROR_CODES`, `EXIT_3_CODES`, and `INFRASTRUCTURE_CODES`, and excluded from `GOVERNOR_RECOVERABLE_CODES`.
- `status.json` `projectionHash`, `validateStatus()`, governor-free `check-spec`, and governor-free `cli/shell-driver.ts` remain unchanged.
- Projection safety: `mapGovernorError()` allowlists safe metadata keys on `GOVERNOR_VENDOR_BLOCKED` (`reason`, `lastCheckedAt`, `nextCheckDueAt`, `routeId`, `operationId`, `runId`, `profile`, `remediation`); all surfaced advisory and error metadata uses only safe integer/string/boolean/null fields with no secrets, prompts, or raw HTTP headers.
- Every modified and added file stays at or under 500 lines and 20,480 bytes.

## Public contract impact

- `policy/errors.ts`: adds `GOVERNOR_VENDOR_BLOCKED` to `SDLC_ERROR_CODES` (exit `3`; `continuation: { action: 'stop', reason: 'HALTED' }`).
- CLI JSON responses: adds optional `vendorAdvisory` (`VendorAdvisory` `1.0.0`) to `status`, `shell status`, `shell watch`, `shell start` (ready brief and started result), `start`, `resume`, `authorize`, `answer`, `approve`, `host check`, and `agent-review --json` when backed by a governor exposing `assessVendorFreshness`. `host check` human output stays valid JSON (embedding `vendorAdvisory` when present); `agent-review` exits `3` on `GOVERNOR_VENDOR_BLOCKED`.
- New read-only CLI commands: `agent-sdlc vendor status [--route <route-id>] [--root <dir>] [--json]` and `agent-sdlc shell vendor-status [--route <route-id>] [--root <dir>] [--json]` (exit `0` for `ok`/`info`, `2` for `warning`, `3` for `blocking`).
- Host skill template: updates `host/skill-templates/agent-sdlc-shell/SKILL.md` with `shell vendor-status`, relaying `vendorAdvisory` warnings/blocks (including on `shell start` briefs), and halting without retry on `GOVERNOR_VENDOR_BLOCKED`.
- Policy & canary: bumping `@evelbulgroz/model-usage-govenor` to `1.5.0` and syncing `.agents/model-usage-policy.json` updates `modelPolicyHash` (2027-01-01 Gemini 3.6 Flash rate and route order) and requires one hosted canary re-qualification after landing.

## Acceptance criteria

1. AC-01: Adapter forwarding, policy sync, and typed vendor-block mapping. Given `@evelbulgroz/model-usage-govenor@1.5.0` returning `vendorAdvisory` or throwing `ERR_VENDOR_AUDIT_BLOCKING`. Then `.agents/model-usage-policy.json` stays aligned with `1.5.0` and `RepositoryModelGovernor` forwards `vendorAdvisory` and maps the block to `GOVERNOR_VENDOR_BLOCKED`. Cases: AC-01.1: `RepositoryModelGovernor.execute()` returns a frozen `vendorAdvisory` matching the governor result on `GovernorPortResult`; AC-01.2: `ERR_VENDOR_AUDIT_BLOCKING` maps to `SdlcError('GOVERNOR_VENDOR_BLOCKED', ...)` with `exitCodeForError === 3`, `isGovernorRecoverableError === false`, and allowlisted safe metadata (`reason`, `lastCheckedAt`, `nextCheckDueAt`, `routeId`, `operationId`, `runId`, `profile`, `remediation`) stripping unexpected fields; AC-01.3: `RepositoryModelGovernor.assessVendorFreshness()` delegates with resolved local policy and `stateRoot` (explicit `executeOptions.stateRoot` or `loadPolicy.resolveDefaultStateRoot(rootDir, env)`) with zero network calls and zero writes; AC-01.4: `.agents/model-usage-policy.json` matches `1.5.0`'s bundled policy modulo `critic-review` limits and `registeredConsumerRoots`.
2. AC-02: Vendor blocks halt continuation without mechanical retry across role and implementation paths. Given a run encountering vendor policy or drift blocking during role execution or task implementation. Then the run transitions to `BLOCKED` with preserved metadata and `computeContinuation()` / `shell watch` halt immediately rather than issuing `INFRASTRUCTURE_RETRY`. Cases: AC-02.1: `blockedReason: 'GOVERNOR_VENDOR_BLOCKED'` produces `isInfrastructureContinuation === false`, `continuation: { action: 'stop', reason: 'HALTED' }`, `hostInvocation.executable === false`, exit code `3`; AC-02.2: `GOVERNOR_ROUTES_EXHAUSTED` with non-empty `lastError.metadata.routesEliminated` containing only `vendor_drift_blocked` or `vendor_audit_stale_blocked` outcomes produces `stop` / `HALTED`; AC-02.3: `GOVERNOR_ROUTES_EXHAUSTED` with transient outcomes (`timeout`, `http_5xx`) or absent `routesEliminated` preserves `INFRASTRUCTURE_RETRY`; AC-02.4: `MinimalExecutor` / `TaskExecutor` rethrow `GOVERNOR_VENDOR_BLOCKED` and vendor-only `GOVERNOR_ROUTES_EXHAUSTED` with metadata intact so `execute-tasks` transitions to `BLOCKED` via `blockForGovernorError()` instead of `FAILED` (`TASK_EXECUTION_FAILED`); AC-02.5: `shell watch` stops on the first vendor-blocked status with zero `resume` calls, and explicit `agent-sdlc resume --run <id>` continues once the audit state is cleared.
3. AC-03: Critic review, checkpointed QA, and `agent-review` propagation. Given a critic execution encountering `GOVERNOR_VENDOR_BLOCKED`, vendor-only `GOVERNOR_ROUTES_EXHAUSTED`, or returning `vendorAdvisory`. Then the block is never deferred, budget-charged as reconciliation failure, or misrouted to quality-correction interrupts, and `agent-review` surfaces the advisory. Cases: AC-03.1: `CriticReviewAdapter.executeReview()` preserves `GOVERNOR_VENDOR_BLOCKED` (including raw `ERR_VENDOR_AUDIT_BLOCKING`) and propagates `result.vendorAdvisory` onto `CriticReviewExecutionResult`; AC-03.2: `deferUnavailableCritic()` returns `null` for `GOVERNOR_VENDOR_BLOCKED` and vendor-only `GOVERNOR_ROUTES_EXHAUSTED` so spec, plan, and legacy QA nodes transition to `BLOCKED` via `blockForGovernorError()`; AC-03.3: checkpointed QA (`review/qa-resources.ts` + `workflow/nodes/review-qa.ts`) settles zero usage when pre-dispatch vendor blocking leaves no ledger entry and transitions to `BLOCKED` via `blockForGovernorError()` instead of throwing `STORE_RECONCILIATION_FAILED` or calling `blockQualityCheckpoint()`; AC-03.4: `agent-review --json` includes `vendorAdvisory` when present, human output prints a `Vendor Advisory` section when `severity !== 'ok'`, and `agent-review` exits `3` on `GOVERNOR_VENDOR_BLOCKED`.
4. AC-04: Live vendor state surfaced across shell and host commands without projection drift. Given a repository with a `RepositoryModelGovernor` (or test governor implementing `assessVendorFreshness`). Then read-only and lifecycle commands attach current `vendorAdvisory` at the CLI boundary while keeping `status.json` immutable and `cli/shell-driver.ts` governor-free. Cases: AC-04.1: `status`, `shell status`, `shell watch`, `host check`, `start`, `resume`, `authorize`, `answer`, `approve`, and `shell start` (ready brief warning on `'blocking'` without local refusal, plus started response) include `vendorAdvisory` in `--json`; AC-04.2: human output and `shell watch` / CLI halt `stderr` banners display severity, finding summaries, and remediation commands when `vendorAdvisory.severity` is `'warning'` or `'blocking'` or halted by `GOVERNOR_VENDOR_BLOCKED`, while `host check` keeps valid JSON human output with optional `vendorAdvisory`; AC-04.3: `check-spec` stays governor-free and never calls `assessVendorFreshness()`; AC-04.4: mutating `vendor-audit.json` between `start` and `status` updates `vendorAdvisory` without triggering `PROJECTION_DRIFT` or invalidating `validateStatus(status.json)`.
5. AC-05: Standalone read-only `vendor status` and `shell vendor-status` commands. Given a repository with local or shared (`MODEL_USAGE_STATE_DIR`) vendor audit state. Then `agent-sdlc vendor status` and `agent-sdlc shell vendor-status` report freshness without side effects. Cases: AC-05.1: `vendor status --json` and `shell vendor-status --json` (with optional `--route <route-id>` and `--root <dir>`) return `VendorAdvisory` and leave audit/ledger directories untouched; AC-05.2: exit code is `0` for `ok`/`info`, `2` for `warning`, and `3` for `blocking`; AC-05.3: human output lists severity, `lastCheckedAt`, `blockedRouteIds`, finding summaries, and remediation commands.
6. AC-06: Fail-safe read-only behavior, offline isolation, and native Codex scoping. Given corrupt sidecar config/state, a synthetic test governor, or a `createNativeCodexCli` instance. Then read-only paths stay safe and isolated. Cases: AC-06.1: malformed `vendor-audit-config.json` or `vendor-audit.json` causes `status`, `shell status`, `host check`, `vendor status`, and `shell vendor-status` to return a `vendorAdvisory` with `severity: 'blocking'` and finding kind `audit_config_invalid` or `audit_state_corrupt` without throwing or failing `reconcile()`; AC-06.2: default `FakeModelGovernor` omits `vendorAdvisory` and performs zero vendor-state disk reads, keeping `host-check.spec.mjs` and `reliability replay` deterministic regardless of ambient host audit files; AC-06.3: `createNativeCodexCli` scopes `assessVendorFreshness()` to its explicit `stateRoot` and `policyPath` with local policy overlays disabled.
7. AC-07: Host skill and documentation alignment. Given a host integrating `agent-sdlc` via `agent-sdlc-shell`. Then host instructions and module READMEs match the implemented contract. Cases: AC-07.1: `host/skill-templates/agent-sdlc-shell/SKILL.md` documents `shell vendor-status`, instructs the host model to relay `vendorAdvisory` warnings/blocks (including on `shell start` briefs), and stops without retrying on `GOVERNOR_VENDOR_BLOCKED`; AC-07.2: `adapters/README.md`, `cli/README.md`, and `policy/README.md` document `GOVERNOR_VENDOR_BLOCKED`, `vendor status`, `shell vendor-status`, `vendorAdvisory`, and `MODEL_USAGE_STATE_DIR` alignment with the scheduled audit timer.

## Failure defenses

- Swallowing `ERR_VENDOR_AUDIT_BLOCKING` into `GOVERNOR_UNAVAILABLE`, wrapping it into `TASK_EXECUTION_FAILED` / `STORE_RECONCILIATION_FAILED` / `QUALITY_REVIEW_BLOCKED`, deferring vendor-only `GOVERNOR_ROUTES_EXHAUSTED` in critics, or letting `shell watch` retry a vendor block is not a success.
- Writing `vendorAdvisory` into `status.json`'s hashed payload (causing `PROJECTION_DRIFT`) is not a success.
- Breaking offline tests (`host-check.spec.mjs`, `reliability replay`) by reading ambient disk state under `FakeModelGovernor` or breaking `host check`'s JSON human output is not a success.
- Leaving `.agents/model-usage-policy.json` out of sync with `1.5.0` (failing `adapters/model-governor.spec.mjs`) is not a success.
- Throwing an unhandled `SyntaxError` or `ModelUsageError` from read-only commands when `vendor-audit-config.json` is malformed is not a success.
- Exceeding 500 lines or 20,480 bytes in `cli/status-projection.ts`, `cli/shell-driver.ts`, `cli/human-result.ts`, `cli/commands/resume.ts`, or `review/critic-review.ts` is not a success.

## Verification plan

- Task 1: upgrade governor to `1.5.0`, sync `.agents/model-usage-policy.json`, add `GOVERNOR_VENDOR_BLOCKED` and shared vendor-block predicates in `policy/errors.ts` and `policy/reliability/failure-classification.ts`, extend `adapters/model-governor.ts` and `testing/fake-model-governor.ts`, verify AC-01.
- Task 2: update `execution/minimal-executor.ts`, `execution/minimal-executor-types.ts`, `execution/task-executor.ts`, `cli/continuation.ts`, `workflow/node-helpers.ts`, `workflow/nodes/review-qa.ts`, `review/qa-resources.ts`, `review/critic-review.ts`, `review/agent-review.ts`, and `cli/native-codex.ts`, verify AC-02, AC-03, AC-06.3.
- Task 3: add `cli/vendor-advisory-surface.ts`, wire `vendor status` and `shell vendor-status`, attach `vendorAdvisory` centrally in `cli/commands/index.ts` and `cli/commands/host-check.ts`, update `cli/human-result.ts`, `cli/cli.ts`, and `cli/commands/host-check.spec.mjs`, verify AC-04, AC-05, AC-06.1, AC-06.2.
- Task 4: update `host/skill-templates/agent-sdlc-shell/SKILL.md`, `adapters/README.md`, `cli/README.md`, `policy/README.md` (AC-07); re-qualify hosted canary for `1.5.0` policy digest.
- Command `pnpm run test:unit`; done bar `pnpm run build && pnpm run typecheck && pnpm run test:unit && node cli/cli.ts reliability replay`.

## Unresolved questions

_None_

## Assumptions

- `@evelbulgroz/model-usage-govenor@1.5.0` is published to GitHub Packages and installed via `pnpm install` before implementation tasks run.
- Hosts running the local `systemd --user` vendor audit timer (`~/.local/state/model-usage`) export `MODEL_USAGE_STATE_DIR` in the environment used to invoke `agent-sdlc`, so `RepositoryModelGovernor` reads the shared timer state automatically.
- Interim route-order overrides in `~/.config/model-usage/local-policy.json` can be removed once `agent-sdlc` upgrades to `1.5.0` and completes canary re-qualification.
