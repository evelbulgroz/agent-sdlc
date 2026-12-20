# CLI & Operator Shell (`cli/`)

Command entrypoints, operator shell driver, Human-in-the-Loop (HITL) interrupt handling, and `status.json` continuation projections for `@evelbulgroz/agent-sdlc`.

## Key Files & Entrypoints

- `cli/cli.ts` — Thin CLI facade (`agent-sdlc`) and `exitCodeForResult` process exit mapper.
- `cli/shell-driver.ts` — Operator shell (`shell start`, `shell status`, `shell reply`, `shell watch`), the only process permitted to drive an orchestrated run for an operator or host chat session.
- `cli/commands/index.ts` — Subcommand handlers (`start.ts`, `authorize.ts`, `resume.ts`, `run-lifecycle.ts`, `pr.ts`, `maintenance.ts`, `skills.ts`, `candidate-learning.ts`, `host-check.ts`).
- `cli/status-projection.ts` — Status projection facade combining `status-document.ts`, `status-result.ts`, `continuation.ts`, `continuation-card.ts`, and `host-invocation.ts`.
- `cli/progress.ts` — Best-effort `stderr` progress line emitter (`<= 240` bytes per line).
- `cli/auto-prune.ts` — Detached post-preflight retention sweep trigger (`AGENT_SDLC_AUTO_PRUNE`).

## Core Invariants

1. **Headless State Engine & Operator Shell Boundary:**
   The engine does not host an interactive REPL. When it hits a HITL boundary (`WAITING_FOR_ANSWERS`, `WAITING_FOR_APPROVAL`, `WAITING_FOR_AUTHORIZATION`, or `RECONCILIATION_CONFLICT`), it pauses via LangGraph `interrupt(...)`, persists state in `runtime.sqlite`, and emits structured JSON on `stdout`.
   - When `--obligations-file` is set, `check-spec` reads only each named `testFile`. A `caseId` that already appears there, or a test title that is still a template hole, a continued expression, an `.each` placeholder, or another unresolved expression, makes `ready: false` and sets `productObligations.occupiedCases` to the id, file, count, and remedy. Constant template interpolations and constant `+` concatenations count as their rendered text. The call after a tagged-template `.each` table is that test's title. `shell start` copies that object onto its not-ready result and does not create a run. `start` rejects the same findings before creating a run. A missing `testFile` is allowed. Rebuilding a stored obligations file into a quality plan does not repeat this check.
   - Product obligations require unique, nonempty `implementationPaths` in the authorized scope. Code obligations must name a non-test implementation path; documentation-only tasks may name the documentation file. Existing documents without the field need migration before a new start or authorization reconstruction.
   - `shell start` validates the draft via governor-free `check-spec` first. Incomplete drafts exit `2` without creating a run; complete drafts exceeding the spec-prompt packing ceiling exit `3`. Ready drafts without `--response-file` print a brief (`briefHash`, owning context, and `AC-NN` lines) and exit `2`. Passing `--response-file` with `{"confirm":true,"briefHash":"<briefHash>"}` starts the run once. Pass `--slug` as kebab-case matching `^[a-z0-9][a-z0-9-]*$`. Leave `AGENT_SDLC_PREFERRED_ROUTES` unset; a set value is the executor's preferred route list (`execution/README.md`). A new slug reads the goal file you pass, so write an in-run revise back into that file before starting it. When `<slug>.tasks.json` or `<slug>.obligations.json` sits beside a `.md` goal file, pass `--task-plan-file` or `--obligations-file`. Omit a flag when its sibling does not exist. Omitting the flag for a sibling that exists is `INVALID_INPUT` and creates no run. `shell start` does not attach the sibling on its own. A host that declares `productEvidence` must pass `--obligations-file` when the draft has acceptance criteria, except a goal file named by `qualificationFixture.spec` or `acceptanceEvidence.canary.spec`: one obligation per declared case. The engine does not invent case ids. The host authors that document.
   - `shell watch` replays mechanical continuations (`resume`, `authorize`) by executing the engine's published `hostInvocation.argv` verbatim without operator prompts or `--retry`, stopping when `continuation.action` is `answer` or `stop`. The published `authorize` argv includes no `--envelope-file`. The engine builds the envelope, and a stored product-obligations file becomes the quality plan when the host declares `productEvidence`.
   - Complete drafts include `specPromptPacking` from the engine's spec-critic measure: `fits`, UTF-8 `byteCount`, `lineCount`, `maxBytes`, and `maxLines`. An overflow makes `check-spec` unready (exit `2`); `shell start` returns `stop` / `SPEC_PROMPT_OVERSIZED` without creating a run. Split the draft rather than increasing the ceiling. Incomplete drafts omit the packing report. Direct `start` rejects overflow before creating a run.
   - `shell reply` validates the operator response against the card's `responseSlots` (`choices` and `changes`) before submitting via the card's published `argv`. An `ESCALATED` `coverage_floor_regression` whose paths sit inside the approved prefixes, and outside high-risk and oracle paths, publishes `approve-correction` or `stop`. The reply repeats the card paths. `stop` consumes the card, leaves task trees unchanged, and the next continuation is `stop`. `shell watch` does not submit that card. Reply flags stay `--run`, `--response-file`, and `--json`.
   - For an eligible typed `test_failure` outside a bound quality checkpoint, status may instead offer `approve-preflight-repair` or `stop`, including on a checkpoint-quality plan. Submit `{"action":"approve-preflight-repair","bindingHash":"<card bindingHash>"}` or the same binding with `stop`; approval is single-use and candidate-bound verification and quality gates remain mandatory. A failure at a bound quality checkpoint retains `quality_review` precedence.
   - `shell status` is read-only. On `GIT_APPROVAL`, both `shell status` and `shell watch` stop and print the worktree path without running `git commit`, `git push`, or adding git flags.
   - A checkpoint `REPORT_SOURCE_MISMATCH` is rejected evidence, not a failed assertion. When validated details are available, task failure metadata and human status show the obligation and expected and observed sources; legacy failures remain readable without invented details. Halt and continuation behavior does not change.
   - Explicit checkpoint-quality findings produce a `quality_review` interrupt and a non-mechanical `answer`, never `resume` or `authorize`. Responses are bound to the exact candidate and findings: `refute`, `confirm`, or `approve-correction`. A `refute` answer may carry inline `claims` (`findingId`, `rationale`, `evidenceHashes`); `resume` writes them as claim-evidence artifacts bound to the answer's `bindingHash`, the only guarded writer for them. Refutation cannot discharge deterministic evidence failures; correction approval names owning tasks, edit paths, rerun obligations, and a one- or two-iteration edit cap.
     Use the strict quality answer record (including `answerId`, `bindingHash`, and nullable `correction`), without the legacy `stateHash` field. `findingIds` echoes the exact findings or deterministic `failureId`; invalid identities, scope, revision, budget, or evidence bindings are rejected before durable response recording. Both `answer --response-file` and explicit `resume --response-file` preserve that record. Refutation hashes identify per-claim JSON evidence records, not an unbound hash bag. After consumption, mechanical recovery finishes only the recorded decision, with at most two retries; deterministic failures halt immediately and cannot be bypassed with manual resume.

2. **Host Continuation Loop & Process Exit Codes (`exit-codes.ts`, `host-invocation.ts`):**
   - The host loop is approve, then authorize with an envelope, then resume until continuation.action is stop or answer by executing hostInvocation. The host does not keep its own retry count. Planning and plan critic run after the envelope is stored.
   - The host runs every executable hostInvocation.argv, including the approval response-file resume and a resume whose retry.allowed is false. packetConsumed true with a null argv is a finished packet when the process exit is 0, 2, 3, or 4.
   - Exit code mapping: `authorize` and `answer` $\to$ `2`; `resume` $\to$ `3`; `stop` with `GIT_APPROVAL` or `COMPLETE` $\to$ `0`; `stop` on `CANCELLED` or `SPEC_REJECTED` $\to$ `4`; other `stop` $\to$ `3`; invalid input/contract $\to$ `64`; policy violation $\to$ `70`.

3. **Infrastructure Retry vs Semantic Repair (`commands/resume.ts`):**
   - Infrastructure `BLOCKED` (`HYDRATION_FAILED`, `GOVERNOR_ROUTES_EXHAUSTED`, or a quota/timeout/transport failure with `executionProvenFalse`) resumes once from its checkpoint (`continuation.reason: 'INFRASTRUCTURE_RETRY'`). A second unchanged failure halts (`continuation.action: 'stop'`, `reason: 'HALTED'`).
   - A modified `tools/.model-usage/local-policy.json` produces a new policy fingerprint (`policy/local-policy-fingerprint.ts`) and re-enables one `INFRASTRUCTURE_RETRY`.
   - Plain `resume` never increments or resets repair counters; `resume --retry` is exclusively for operator-initiated retry after `FAILED` or `ESCALATED`.

4. **In-Flight Observability: Stderr Progress Lines & Live Status Projections (`progress.ts`, `status-projection.ts`):**
   - **Streaming progress lines (`progress.ts`):** Mutating commands (`start`, `resume`, `approve`, `authorize`, `answer`) emit `agent-sdlc: progress <ISO-8601> state=<STATE> revision=<rev> [task=<id>] [role=<role>] [step=<n>] [activity=<model|tool:<name>|tool:other>]` to `stderr` (at most 240 bytes, deduplicating consecutive identical lines). Never emits prompt text, tool arguments, or file paths; sink errors are swallowed so they never alter runtime state.
   - **Live run projections (`status-projection.ts`, `projection-artifacts.ts`):** Every state transition projects machine-readable `status.json` (current state, `runtimeRevision`, per-task DAG status, token/cost summary, pending interrupt/continuation card, and fleet friction summary) alongside human-readable `intent.md`, `plan.md`, `decisions.md`, and `candidate-learnings.json`, inspectable at any time via read-only `agent-sdlc shell status --run <run-id> [--json]`. A preflight or committed-tree verifier halt adds optional `integrationFailure` (`haltPath`, `classification`, `category`, `targetPaths`, `continuation`), and an `ESCALATED` run projects its stored `blockedReason`, including `AUTONOMOUS_REPAIR_RETIRED`.

## Commands

```bash
# Operator shell (canonical interactive / host-session surface)
agent-sdlc shell start --slug <slug> --goal-file docs/specs/drafts/<slug>.md \
  [--obligations-file docs/specs/drafts/<slug>.obligations.json] \
  [--task-plan-file docs/specs/drafts/<slug>.tasks.json] [--json]
agent-sdlc shell start --slug <slug> --goal-file docs/specs/drafts/<slug>.md \
  --response-file <path-to-brief-confirmation.json> --json
agent-sdlc shell watch --run <run-id> [--json]
agent-sdlc shell reply --run <run-id> --response-file <path> [--json]
agent-sdlc shell status --run <run-id> [--json]

# Spec validation (governor-free, no run created). shell start forwards the same sibling flags.
agent-sdlc check-spec --goal-file docs/specs/drafts/<slug>.md \
  [--obligations-file docs/specs/drafts/<slug>.obligations.json] \
  [--task-plan-file docs/specs/drafts/<slug>.tasks.json] [--json]

# Offline pilot planning bindings
agent-sdlc check-spec --pilot-preview --pilot-base-commit <full-commit-sha> \
  --goal-file <path> --task-plan-file <path> --obligations-file <path> --json

# Read-only smoke approval preflight (no launch)
agent-sdlc pilot smoke-preflight --file <manifest.json> --governor-root <dir> \
  --codex-binary <path> [--root <engine-dir>] [--approved-hash <hash>] --json

# Headless lifecycle & maintenance subcommands
agent-sdlc list [--json]
agent-sdlc status --run <run-id> [--json]
agent-sdlc cancel --run <run-id> [--json]
agent-sdlc export --run <run-id> --dest export.json [--overwrite] [--json]
agent-sdlc prune-runs [--dry-run] [--json]
agent-sdlc host check [--root <dir>] [--json]
agent-sdlc run init --slug <kebab-slug> [--owner <id>] [--orchestrated] [--root <dir>] [--json]
agent-sdlc telemetry record [--run <slug>] [--stdin | --result <file>] [--root <dir>] [--json]
agent-sdlc telemetry export --slug <slug> [--dest <file>] [--root <dir>] [--json]
agent-sdlc host scaffold --package <dir> [--profile-id <id>] [--root <dir>] [--overwrite] [--dry-run] [--json]

# Project learnings store (`.agents/sdlc-host.json` `learnings`); `validate` exits 2 on any invalid line
agent-sdlc learnings search --query <text> [--scope <s>] [--limit <n>] [--root <dir>] [--store <path>] [--json]
agent-sdlc learnings add --file <path> | --stdin [--upsert] [--json]
agent-sdlc learnings prune --key <key> | --missing-files [--apply] [--json]
agent-sdlc learnings validate [--json]
agent-sdlc learnings stats [--json]
agent-sdlc learnings graduations [--advisory|--warn-only] [--root <dir>] [--store <path>] [--json]   # exits 1 when graduated entries remain unless advisory
```

`--pilot-preview` requires a clean repository root at the exact base commit and
an explicit task plan with admitted case-level obligations for every task. On success,
`pilotPreview.manifest` carries the derived authorization scope and the expected
task plan and base brief hashes. Single-task manifests keep schema `1.0.0` and
top-level authored, removed and generated paths. Multi-task manifests use schema
`2.0.0` and bind those paths separately for each task in integration order, with
explicit dependencies. A file shared by two tasks does not widen either task's scope.
The comparison hash excludes run identity and timestamps; stored run hashes keep
their existing semantics.
`pilotPreview.planningManifestHash` binds those fields. Hosts can use
`validatePilotPlanningManifest` and `hashPilotPlanningManifest` from
`@evelbulgroz/agent-sdlc/pilot-planning-manifest`. This is an offline planning
record, not a launch authorization. No run, worktree, or model call is created.

`pilot smoke-preflight` accepts a strict `pilot-smoke` manifest (`schemaVersion:
"1.0.0"`). `sources` supplies `engineCommit` and `governorCommit` for clean
checkouts. `policy` supplies `fileSha256` for the committed governor
`policy/default-policy.json` and the declared `effectivePolicyHash`. `budget`
supplies a distinct `scopeId`, an absolute Unix-millisecond `deadlineAtMs`,
`ceilingEstimatedMicrousd`, and `acceptEstimatedNotHardBillingCap: true`.
Each of `api` and `codex` supplies its own `runId`, `operationId`, governor
`inputHash`, and `reserveEstimatedMicrousd`. The reservations must sum exactly
to the ceiling.
`codex` also supplies `version`, `executableSha256`, `companionSha256`, and
`launchConfigHash`. Keep the manifest outside the pinned checkouts.

Preflight checks the source commits, committed policy bytes and metered API
route, and the two executable hashes without launching either binary. It emits
the exact smoke-only registration and `manifestHash`; supplying that digest
separately as `--approved-hash` checks for drift, not permission to spend.
The exact provider destination, effective policy hash, Codex version and launch
configuration are not verified by this read-only command. The governor adapter
enforces the exact destination during production preparation and dispatch.
The offline smoke rehearsal rechecks the raw and
effective policy digests, fixed no-bridge launch config, both input hashes, and the computed
API reservation against the supplied digest before dispatching to fixtures.
The internal smoke runner also refuses to resume an attempted scope and
requires settled identity evidence from the API before starting Codex.
The governor rechecks the raw policy digest from its own dispatch read.
A successful preflight result is still `offline-only`: no credentials,
registration, worktree, or provider call. An estimated reservation is not a
hard provider billing cap.

`pilot smoke-prepare` is the production approval preview. Run it from a clean
source checkout with `node cli/cli.ts pilot smoke-prepare --governor-root <dir>
--codex-binary <path> --json`. It measures both committed revisions, the fixed
policy, exact probe requests, executables, runtime and trust bundle. It reads
no credentials, creates no ledger, and makes no provider calls. Save only the
returned `manifest` object outside the checkouts and review its `manifestHash`
separately. The approval expires after 20 minutes.

After explicitly approving the digest and the estimated USD 0.10 reservation,
call `pilot smoke-run --file <manifest.json> --approved-hash <digest>
--governor-root <dir> --codex-binary <path> --json` through the same source CLI,
inside a non-root `agent-sdlc-smoke-*.service` user unit with cgroup v2 delegation.
Make distinct, dedicated `OPENAI_API_KEY` and `CODEX_API_KEY` credentials
available to that process without passing them on the command line. The runner
checks the sandboxed Codex version, never resumes an attempted scope, and
stores evidence in `~/.agent-sdlc-pilot-smoke`. A match reports only smoke model
identity parity; it is not a scored comparison. The estimated reservation is
not a hard billing limit, and one CONNECT tunnel can carry multiple requests.

The host can validate the paired activation record with
`validatePilotActivationManifest` and derive its shared governor grant with
`pilotActivationRegistration` from `@evelbulgroz/agent-sdlc/pilot-activation-manifest`.
It pins both runs, their routes, the exact base policy bytes and effective-policy
hash, an explicit fixture read allowlist, and the budget deadline. Offline
preparation checks a separate trusted approval of the manifest hash, run and
arm. There is no shell flag that enables live dispatch.

The read-only `projectPilotTaskReceipt` export from
`@evelbulgroz/agent-sdlc/pilot-task-receipt` checks the stored artifact hash,
approved task-grant hash, and activation manifest. It projects recorded task
outcomes, candidate-bound package and QA evidence, and redacted governor
accounting. Supply both hashes from trusted local records, not from the
receipt under inspection. The projection is not a scored comparison: it
does not attest canonical preflight, operator effort, or actual charges.
