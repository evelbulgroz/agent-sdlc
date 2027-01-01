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
   - Internally initialized pinned runs publish an `answer` continuation with an `envelope` slot instead of mechanical authorization. See the [pinned reply contract](../host/implementation-routes.md). `shell start` on the stock binary only previews pinned routes. The opt-in launcher below can initialize one.
   - Complete drafts include `specPromptPacking` from the engine's spec-critic measure: `fits`, UTF-8 `byteCount`, `lineCount`, `maxBytes`, and `maxLines`. An overflow makes `check-spec` unready (exit `2`); `shell start` returns `stop` / `SPEC_PROMPT_OVERSIZED` without creating a run. Split the draft rather than increasing the ceiling. Incomplete drafts omit the packing report. Direct `start` rejects overflow before creating a run.
   - `check-spec --implementation-route <route-id>` resolves the route as `shell start` does and adds `pinnedRoute: {routeId, findings}`; a non-empty list makes `ready` false. Each finding is `{code, taskId, message}` with code `PIN_REQUIRES_APPROVED_MANIFEST` (no manifest or a `1.0.0` manifest) or `UNSUPPORTED_TASK_MUTATION` (a task sets `retirement`, `removedPaths`, `generatedOutputs`, `generatorCommand` or `dependencyMutations`; one finding per task names every field). Task count and slice count add no finding. The check reads only the task manifest and the host profile. Without the flag the output has no `pinnedRoute`. `shell start --implementation-route` passes the route to its internal check and, for an otherwise complete spec with findings, returns `pinnedRoute` with `stop` / `PINNED_PLAN_INELIGIBLE` before any run exists; `SPEC_PROMPT_OVERSIZED` takes precedence. A plan `shell start` accepts can still be denied at qualification with `PLAN_EXCEEDS_SEGMENT_LIMIT` when the first attempts exceed `runMaxSegments`.
   - `shell reply` validates the operator response against the card's `responseSlots` (`choices` and `changes`) before submitting via the card's published `argv`. An `ESCALATED` `coverage_floor_regression` whose paths sit inside the approved prefixes, and outside high-risk and oracle paths, publishes `approve-correction` or `stop`. The reply repeats the card paths. `stop` consumes the card, leaves task trees unchanged, and the next continuation is `stop`. `shell watch` does not submit that card. Reply flags stay `--run`, `--response-file`, and `--json`.
   - For an eligible typed `test_failure` outside a bound quality checkpoint, status may instead offer `approve-preflight-repair` or `stop`, including on a checkpoint-quality plan. Submit `{"action":"approve-preflight-repair","bindingHash":"<card bindingHash>"}` or the same binding with `stop`; approval is single-use and candidate-bound verification and quality gates remain mandatory. A failure at a bound quality checkpoint retains `quality_review` precedence.
   - `shell check-run` is a zero-segment pre-admit probe that never touches the segment ledger (`ledgerUnchanged`). It runs plan readiness and the sandbox capability probes (bwrap, strace, systemd delegation, corepack, registry auth, host timeout) for real. Pins, digests, hydration and each task's named check need an admitted run, so they report `fail`/`skipped` with `NOT_RUNNABLE_BEFORE_START`; the check never runs outside the sandbox. Exit `0` only when every entry passes, otherwise `2`. Per-entry causes and length-capped, redacted output tails are in `entries`.
   - `shell status` is read-only. On `GIT_APPROVAL`, both `shell status` and `shell watch` stop and print the worktree path without running `git commit`, `git push`, or adding git flags.
   - `shell discard --run <run-id> --confirm` fences a stopped, unmerged run and removes only its verified worktrees. It refuses an active claim, active reservation, or unverifiable closure. A closed financial hold is retained unchanged. If cleanup is pending, the same command retries cleanup without reopening execution. Status and archive retain the discard receipt.
   - A checkpoint `REPORT_SOURCE_MISMATCH` is rejected evidence, not a failed assertion. When validated details are available, task failure metadata and human status show the obligation and expected and observed sources; legacy failures remain readable without invented details. Halt and continuation behavior does not change.
   - Explicit checkpoint-quality findings produce a `quality_review` interrupt and a non-mechanical `answer`, never `resume` or `authorize`. Responses are bound to the exact candidate and findings: `refute`, `confirm`, or `approve-correction`. A `refute` answer may carry inline `claims` (`findingId`, `rationale`, `evidenceHashes`); `resume` writes them as claim-evidence artifacts bound to the answer's `bindingHash`, the only guarded writer for them. Refutation cannot discharge deterministic evidence failures; correction approval names owning tasks, edit paths, rerun obligations, and a one- or two-iteration edit cap.
     Use the strict quality answer record (including `answerId`, `bindingHash`, and nullable `correction`), without the legacy `stateHash` field. `findingIds` echoes the exact findings or deterministic `failureId`; invalid identities, scope, revision, budget, or evidence bindings are rejected before durable response recording. Both `answer --response-file` and explicit `resume --response-file` preserve that record. Refutation hashes identify per-claim JSON evidence records, not an unbound hash bag. After consumption, mechanical recovery finishes only the recorded decision, with at most two retries; deterministic failures halt immediately and cannot be bypassed with manual resume.

2. **Host Continuation Loop & Process Exit Codes (`exit-codes.ts`, `host-invocation.ts`):**
   - The host loop is approve, then authorize with an envelope, then resume until continuation.action is stop or answer by executing hostInvocation. The host does not keep its own retry count. Planning and plan critic run after the envelope is stored.
   - The host runs every executable hostInvocation.argv, including the approval response-file resume and a resume whose retry.allowed is false. packetConsumed true with a null argv is a finished packet when the process exit is 0, 2, 3, or 4.
   - Exit code mapping: `authorize` and `answer` $\to$ `2`; `resume` $\to$ `3`; `stop` with `GIT_APPROVAL` or `COMPLETE` $\to$ `0`; `stop` on `CANCELLED` or `SPEC_REJECTED` $\to$ `4`; other `stop` $\to$ `3`; invalid input/contract $\to$ `64`; policy violation $\to$ `70`.

3. **Infrastructure Retry vs Semantic Repair (`commands/resume.ts`):**
   - Infrastructure `BLOCKED` (`HYDRATION_FAILED`, `GOVERNOR_ROUTES_EXHAUSTED`, or a quota/timeout/transport failure with `executionProvenFalse`) resumes once from its checkpoint (`continuation.reason: 'INFRASTRUCTURE_RETRY'`). A second unchanged failure halts (`continuation.action: 'stop'`, `reason: 'HALTED'`).
   - A pinned Codex check that fails on the base tree or on the candidate stores `FAILED` with `TASK_EXECUTION_FAILED`, `lastError.metadata.reason` (`PINNED_CHECK_BASELINE_FAILED`, `PINNED_CHECK_CANDIDATE_FAILED`, or `PINNED_CHECK_UNUSABLE`), `exitCode` when available, and a bounded `outputTail`. It is never an `INFRASTRUCTURE_RETRY`: continuation is `stop` / `HALTED` (`workflow/README.md`). Fix the host check, then start a new run.
   - A route with `hostPreflight` runs that host `verify.argv` once on the base tree and once on the accepted candidate ([pinned host preflight](../host/pinned-host-preflight.md)). Failure stores `FAILED` with `TASK_EXECUTION_FAILED` and `lastError.metadata.reason`: `PINNED_HOST_PREFLIGHT_BASELINE_FAILED` (the base verify, receipt, or coverage check failed), `PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED` (the same check failed on the candidate), or `PINNED_HOST_PREFLIGHT_UNUSABLE` (worktree, hydration, preparation, environment, timeout, or deadline, with `metadata.phase` and `metadata.stage`). A route without the key is unchanged and keeps the sandboxed preflight. A failed or interrupted host preflight is not rerun.
   - A modified `tools/.model-usage/local-policy.json` produces a new policy fingerprint (`policy/local-policy-fingerprint.ts`) and re-enables one `INFRASTRUCTURE_RETRY`.
   - Plain `resume` never increments or resets repair counters; `resume --retry` is exclusively for operator-initiated retry after `FAILED` or `ESCALATED`.

4. **In-Flight Observability: Stderr Progress Lines & Live Status Projections (`progress.ts`, `status-projection.ts`):**
   - **Streaming progress lines (`progress.ts`):** Mutating commands (`start`, `resume`, `approve`, `authorize`, `answer`) emit `agent-sdlc: progress <ISO-8601> state=<STATE> revision=<rev> [task=<id>] [role=<role>] [step=<n>] [activity=<model|tool:<name>|tool:other>]` to `stderr` (at most 240 bytes, deduplicating consecutive identical lines). Never emits prompt text, tool arguments, or file paths; sink errors are swallowed so they never alter runtime state.
   - **Live run projections (`status-projection.ts`, `projection-artifacts.ts`):** Every state transition projects machine-readable `status.json` (current state, `runtimeRevision`, per-task DAG status, token/cost summary, pending interrupt/continuation card, and fleet friction summary) alongside human-readable `intent.md`, `plan.md`, `decisions.md`, and `candidate-learnings.json`, inspectable at any time via read-only `agent-sdlc shell status --run <run-id> [--json]`. A preflight or committed-tree verifier halt adds optional `integrationFailure` (`haltPath`, `classification`, `category`, `targetPaths`, `continuation`), and an `ESCALATED` run projects its stored `blockedReason`, including `AUTONOMOUS_REPAIR_RETIRED`.

## Commands

`shell start --implementation-route <route-id>` on the stock `agent-sdlc`
binary previews an exact [host route capability](../host/implementation-routes.md)
and binds it into the brief hash. That preview stops with
`IMPLEMENTATION_ROUTE_DISPATCH_DISABLED`. Confirming it does not create a run
or fall back to the unpinned route.

### Opt-in Codex implementation route

The stock binary never launches Codex. A live `cli-segment` route runs the
same shell arguments through `createNativeCodexCli` from
`@evelbulgroz/agent-sdlc/native-codex`. Qualify the patched `0.178.0` pair
first ([Codex install addendum](../docs/codex-install.md)). The host profile
must be schema `1.7.0` and must declare that `routeId` under
`implementationRoutes` with `transport: "cli-segment"` and the
`runtimeDigest` from `inspectCodexInstallation`. Pass a schema `2.0.0` task
manifest with `--task-plan-file`. Pass `--obligations-file` when the ordinary
shell contract requires it.

```js
import { createNativeCodexCli } from '@evelbulgroz/agent-sdlc/native-codex';

const cli = createNativeCodexCli({
  rootDir, stateRoot, policyPath, expectedPolicyDigest,
  ledgerWrites: 'readers-upgraded', codex, pnpmDirectory, signal,
});
const outcome = await cli(process.argv.slice(2));
process.exitCode = outcome.exitCode;
console.log(process.argv.includes('--json') ? JSON.stringify(outcome.result) : outcome.human);
```

`rootDir`, `stateRoot`, and `policyPath` are absolute. `expectedPolicyDigest`
is the qualified governor policy digest. `codex` is the
`CodexRuntimeConfiguration` from the install addendum: absolute binary paths
and the `CODEX_*` variable name, never the key. `ledgerWrites` must be
`"readers-upgraded"`. Pass `pnpmDirectory` when a pinned check runs `pnpm`.
Set `enableGovernedQa: true` only when a non-OpenAI `critic-review` route is
registered. Local policy overlays are disabled. Field rules and registration
limits are in [Implementation route capabilities](../host/implementation-routes.md).

Run the launcher, not `agent-sdlc`, for every step below.

```bash
node launcher.mjs shell start --slug <slug> --goal-file <goal.md> \
  --task-plan-file <slug>.tasks.json --implementation-route <route-id> --json
```

The first start returns `continuation.action` `answer`, `reason`
`BRIEF_CONFIRMATION_REQUIRED`, `briefHash`, and `implementationRoute`. Write
`{"confirm":true,"briefHash":"<briefHash>"}` and repeat that command with
`--response-file`. The run opens in `WAITING_FOR_APPROVAL`. Copy
`hostInvocation.responseDocument`, set `action` to `approve`, and submit it:

```bash
node launcher.mjs shell reply --run <run-id> --response-file <approval.json> --json
node launcher.mjs shell watch --run <run-id> --json
```

`shell watch` does not approve the authorization card. When
`continuation.action` is `answer` and `responseSlots.field` is `envelope`,
copy `hostInvocation.responseDocument` and replace `envelope` with a schema
`2.0.0` run authorization. Keep `implementationRouteId` equal to the selected
route, `implementationTransport` equal to `cli-segment`, and the cost ceiling,
`implementationCredentialMode`, and `implementationDataScope` inside the host
capability. Include that run's ordinary authorization fields: `runId`,
`approvedSpecHash`, `taskManifestHash`, `baseCommitSha`, package and path
scope, quality plan, and isolated edit and check operations. `interruptId`
and `stateHash` must match the current card. Submit the file with
`shell reply`. Do not call `authorize`. Run `shell watch` again. It replays
mechanical continuations until the next `answer` or `stop`.

A reply or later `shell watch` through the stock binary stops with
`IMPLEMENTATION_ROUTE_DISPATCH_DISABLED`. A goal or task-manifest change
after the brief is a stale confirmation. Start again without
`--response-file`.

The governor counts segments across every run in the state root. When that
count reaches `segments.instanceMaxSegments`, route assessment stops the run
before registration with `TASK_PLAN_INVALID`, `GOVERNOR_ROUTE_NOT_ELIGIBLE` and
`governorReason` `segment-quota`. After the operator raises the limit and
rebinds `expectedPolicyDigest`, `resume` continues the same run. A segment the
governor denies ends the run as `FAILED` with `lastError.metadata.reason`
`PINNED_SEGMENT_DENIED` and the governor's `segmentReason`; continuation is
`stop` / `HALTED`. Other non-completed outcomes still throw
`OPERATION_NOT_PERMITTED` and carry `segmentStatus`, `segmentReason` and
`segmentTerminal` in the `--json` error metadata.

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
agent-sdlc shell check-run --implementation-route <route-id> --task-plan-file <file> [--json]
agent-sdlc shell discard --run <run-id> --confirm [--json]

# Spec validation (governor-free, no run created). shell start forwards the same sibling flags.
agent-sdlc check-spec --goal-file docs/specs/drafts/<slug>.md \
  [--obligations-file docs/specs/drafts/<slug>.obligations.json] \
  [--task-plan-file docs/specs/drafts/<slug>.tasks.json] [--json]

# Headless lifecycle & maintenance subcommands
agent-sdlc list [--json]
agent-sdlc status --run <run-id> [--json]
agent-sdlc cancel --run <run-id> [--json]
agent-sdlc export --run <run-id> --dest export.json [--overwrite] [--json]
agent-sdlc prune-runs [--dry-run] [--json]
agent-sdlc host check [--root <dir>] [--json]
agent-sdlc run export-fixture --run <run-id> [--run-dir <dir>] [--dest <file>] [--overwrite] [--json]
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
