# Policy, Authorization, Planning & Reliability (`policy/`)

Run Authorization Envelope validation, Task DAG planning and serialization rules, state and schema contracts, typed error taxonomy (`SdlcError`), and offline reliability replay and hosted canary qualification.

## Key Files & Entrypoints

- `policy/authorization.ts` — `RunAuthorizationEnvelope` creation, cryptographic hash binding, scope derivation (`deriveScopeFromDraft`), and operation permission guards.
- `policy/task-planner.ts` & `policy/policy-gate.ts` — Task DAG planning, per-task complexity scoring (`<= 20`), topological serialization, and contract-sink synthesis.
- `policy/contracts.ts` — Closed state schemas, allowed tool definitions (`ALLOWED_TOOLS`), and structural validators (`policy/contracts/*`).
- `policy/errors.ts` — `SdlcError` and `SDLC_ERROR_CODES`.
- `policy/reliability.ts` & `policy/canary-planning-files.ts` — Offline reliability corpus replay, read-only SQLite reliability reporting, and hosted canary qualification (`policy/reliability/*`).
- `policy/reversible-decisions.ts` & `policy/local-policy-fingerprint.ts` — Standard repository decision rules and local model-usage policy fingerprinting.

## Core Invariants

1. **Run Authorization Envelope (`authorization.ts`):**
   Execution past `SPEC_APPROVED` requires an affirmative envelope binding:
   - `approvedSpecHash`: SHA-256 of the approved specification.
   - `approvedPlanPolicyHash`: SHA-256 of authorization *inputs* (`runId`, `approvedSpecHash`, `baseCommitSha`, sorted packages/paths, `maxSemanticRepairs`, git flags) — distinct from runtime `taskPlanHash`.
   - `preparationPolicyHash` (optional): SHA-256 of the host's normalized `verificationPreparation` policy, present only when the host declares builds and then folded into `approvedPlanPolicyHash`. Validation recomputes it from the current host profile; a missing binding while builds are declared, or any policy change, fails closed with `AUTHORIZATION_INVALID` (reauthorize). Envelopes for hosts without preparation are unchanged.
   - `baseCommitSha`: Git commit from which worktrees branch (a later repo `HEAD` does not invalidate an in-flight envelope).
   - `allowedPackages`, `allowedPathPrefixes`, `maxSemanticRepairs` (default `2`), and `expiresAt`.
   - `allowedOperations`: `editIsolatedWorktree`, `runAllowlistedCommands`, and `createDetachedWorktree` must be `true`; `createBranch`, `createLocalCommits`, `push`, and `openPullRequest` are opt-in; `merge` and `deploy` fail closed if `true`.

2. **Task DAG Planning & Serialization (`task-planner.ts`, `contracts/dag-schema.ts`):**
   - Legacy task plans at `schemaVersion: "1.0.0"` remain supported with their original hash projection and mutable DAG-task shape. New quality-policy task plans use strict `schemaVersion: "2.0.0"` decoding and include the approved quality policy/hash, frozen host adapter bindings, and evidence obligations; their task definition omits mutable execution state. `quality-policy.ts` provides `isCheckpointQualityPlan()` and `getCheckpointQualityPolicy()` so callers select semantics from the validated plan version rather than snapshot guesses.
   - `contracts/quality-schema.ts` exports closed versioned schemas for evidence policy, adapter registration, obligations, candidate binding, requests/reports/receipts, invocation and budget records, task revisions, closures, human answers, and retrieval packets. `validateQualityPlan()` checks policy/adapter hashes, explicit checkpoint-review capacity, criterion/case ownership, adapter capabilities, and path scopes. `validateEvidenceReportForRequest()` binds case/file/obligation identities and clean-success attempt history to the engine request. Hashes use canonical JSON and SHA-256; host runner formats are normalized outside the engine.
   - Optional sibling `--task-plan-file <path>` (`schemaVersion: "1.0.0"`) groups `enabling`, `vertical`, and `activation` slices. Every frozen `AC-NN` has exactly one non-enabling owner. Version `2.0.0` is opt-in and does not change legacy resume interpretation.
   - Per-task ceilings: $\le 5$ ACs, $\le 8$ authored paths, $\le 5$ path prefixes, $\le 3$ delivery layers, $\le 1$ dependency mutation, and complexity score $\le 20$ (`TASK_DECOMPOSITION_REQUIRED`, exit `64`).
   - A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count. Capacity is (S + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1). additionalCandidateReviews stays 1, followUpDispatches stays 1, and maxLogicalDispatches stays 24, so five such slices need 24 and six need 28. check-spec does not enforce this count. Authorize rejects a plan whose required capacity exceeds maxLogicalDispatches. Do not raise that cap.
   - Optional `retirement: true` on a task joins one static closure before `taskPlanHash`. A sibling whose resolved relative importers all sit in that union is added to exactly one retirement task. Unresolved imports and paths outside `allowedPathPrefixes` are plan-critic P1s and add no path. A `node:` import and a package subpath that names no walked file are not unresolved. A bare specifier that names a walked file is. The plan critic recomputes those blockers from the stored plan when process memory has none, and that recompute does not change `taskPlanHash`. `accept_residual` does not expand the plan.
   - Shared kernel tasks (`packages/*`) serialize before dependent consumers; contract producers (`registry`, `authentication`) serialize before consumers (`api-gateway`, `pwa-frontend`).

3. **Reliability Replay, Stratified Reporting & Hosted Canary Gate (`reliability.ts`, `policy/reliability/report.ts`, `policy/reliability/canary.ts`):**
   - `agent-sdlc reliability report [--json]` provides the existing task reliability metrics, strata and failure recurrence.
   - `agent-sdlc reliability routes [--run <id[,id...]>] [--json]` reads ordinary live and archived SQLite records with governor accounting. Its v2 JSON separates requested-route cohorts from observed execution, retains unknown and mixed routes, and flags missing or conflicting data. Usage totals include coverage; a CLI segment is not a physical API call. Selected runs are shown side by side, with missing or different input fingerprints called out. The report makes no default-route recommendation and never invokes a provider.
   - `agent-sdlc reliability replay --json` validates the closed corpus (`testing/reliability-corpus/`) with provider credentials removed (`providerOperations: 0`).
   - `agent-sdlc canary check` and `canary qualify --run <run-id> --json` enforce hosted canary qualification (1 vertical slice/task, $\le 2$ ACs, $\le 3$ authored files, complexity $\le 10$, non-high-risk, no contract/dependency/generated outputs, `0` rejected mutations, `0` semantic repairs, green verification + QA critic), writing mode-`0600` evidence to `<stateDir>/canary-qualification.json` (e.g. `tools/.agent-sdlc/canary-qualification.json`).
   - **Hash Binding & Staleness:** Qualification binds five hashes—`repositoryId`, `workflowHash`, `boundedPlanningHash` (`policy/canary-planning-files.ts`), `implementerRoleHash`, and `modelPolicyHash` (`.agents/model-usage-policy.json`). Any drift in those four code/policy hashes marks the receipt `CANARY_STALE` (or `CANARY_REQUIRED` if missing/failed), blocking non-canary multi-task runs; documentation-only commits (`*.md`) preserve qualification across `HEAD` advances.
   - **Failure Categories & Unmerged-Fixture Invariant:** Qualification classifies failures into `STALE_BASE_COMMIT`, `IMPLEMENTER_NON_COMPLETED`, `REPAIR_INVOKED`, `INVALID_EDIT`, `VERIFICATION_FAILURE`, and `QA_ACCEPTANCE_DIVERGENCE`. Because `execution/ac-coverage.ts` treats `@ac` tags already present on `HEAD` as `baselineTestCitations`, a standing canary fixture must stop at `READY_FOR_GIT_APPROVAL` and **never** be merged into `main`.

## Error Taxonomy (`SdlcError`)

| Category | Error Codes (`policy/errors.ts`) |
|---|---|
| **Input & Contract** | `INVALID_INPUT`, `INVALID_CONTRACT`, `INVALID_TRANSITION`, `PATH_OUTSIDE_ROOT`, `PATH_CONTAINMENT_VIOLATION`, `INPUT_OVERSIZED` |
| **Run & Lifecycle** | `RUN_NOT_FOUND`, `RUN_ALREADY_EXISTS`, `RUN_CANCELLED`, `RUN_REJECTED`, `STALE_RESPONSE`, `INTERRUPT_RESOLVED` |
| **Authorization** | `AUTHORIZATION_INVALID`, `AUTHORIZATION_EXPIRED`, `OPERATION_NOT_PERMITTED` |
| **Governor Bridge** | `GOVERNOR_UNAVAILABLE`, `GOVERNOR_BUDGET_DENIED`, `GOVERNOR_CONCURRENCY_DENIED`, `GOVERNOR_ROUTES_EXHAUSTED`, `GOVERNOR_RUN_DEADLINE_EXPIRED`, `MODEL_OUTPUT_INVALID`, `BUDGET_EXHAUSTED` |
| **Worktree & Execution** | `WORKTREE_DIRTY`, `WORKTREE_FAILED`, `HYDRATION_FAILED`, `PREFLIGHT_FAILED`, `REPAIR_BUDGET_EXCEEDED`, `HIGH_RISK_PATH_VIOLATION`, `TASK_PLAN_INVALID`, `TASK_EXECUTION_FAILED`, `ROLE_EXECUTION_FAILED`, `CAPACITY_LIMIT_EXCEEDED` |
| **Reconciliation & Git** | `RECONCILIATION_CONFLICT`, `GIT_COMMIT_FAILED`, `BRANCH_ALREADY_EXISTS`, `BRANCH_ALREADY_CHECKED_OUT`, `POLICY_VIOLATION`, `INVALID_DECISION_RULE` |
| **Critic Review** | `AUTHOR_VENDOR_UNKNOWN`, `IDENTICAL_REVIEWER_VENDOR`, `CRITIC_REVIEW_FAILED` |
| **Storage & Store** | `STORE_BUSY`, `STORE_CORRUPT`, `STORE_VERSION_UNSUPPORTED`, `STORE_RECONCILIATION_FAILED`, `ARTIFACT_CORRUPT`, `PROJECTION_DRIFT`, `INTERNAL_ERROR` |
