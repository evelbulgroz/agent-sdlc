# Task Execution & Acceptance Coverage (`execution/`)

Inner-loop implementer execution (`--executor minimal`), allowlisted workspace tools, path containment guards, execution-backed acceptance-criteria (`@ac`) coverage, and failure trace capture.

## Key Files & Entrypoints

- `execution/minimal-executor.ts` — The sole implementer executor (`GovernedWorkingSetWorker`: capped at 150 calls, 60 minutes, and 3 verification attempts).
- `execution/minimal-prompt.ts` & `execution/minimal-verification.ts` — Compact working-set prompt assembly, two-call `AUDIT_REQUIRED` completion gate, and post-done verification runner.
- `execution/task-executor.ts` — Task-level orchestration inside isolated worktrees (`task-worktree-preparation.ts`, `task-verification-plan.ts`, `task-acceptance-evidence.ts`, `task-quality-gate.ts`, `task-tree-delta.ts`, `task-scope.ts`).
- `execution/preflight-repair-executor.ts` and `execution/preflight-repair-reconcile.ts` — Approved-edit capture and owner-only reconciliation proof for legacy-plan preflight repair.
- `execution/tools.ts` — Allowlisted tool dispatcher (`tool-read.ts`, `tool-search.ts`, `tool-mutations.ts`, `tool-commands.ts`, `tool-path-guards.ts`, `read-window.ts`).
- `execution/ac-coverage.ts` — Deterministic `@ac AC-NN` and `@case AC-NN.N` test citation and execution-evidence verifier (`ac-citations.ts`, `ac-worktree-coverage.ts`, `ac-author-feedback.ts`, `test-execution-evidence.ts`, `coverage-advisory.ts`).
- `execution/pipeline-executor.ts` & `execution/pipeline-deterministic-roles.ts` — Post-implement (`cleaner`, `hardener`) and pre-review (`architect`) role pipeline runner.
- `execution/local-api-signals.ts` — Repository-local API misuse guards and diagnostic emitters.
- `host/evidence-port.ts` — Framework-neutral `executeEvidence(request, registration, context, spawn, store, callbacks?)` host-command boundary; `host/evidence-types.ts` defines injected collaborators, and `host/evidence-store.ts` adapts `runtimeStore.quality` lifecycle and budget transactions.

## Offline pilot fixture bridge

With the patched model-observation build, the dependent-task rehearsal matches
implementation identity receipts after reopening the ledger. The API arm uses
the production loop and OpenAI adapter with scripted HTTP responses; the Codex
arm uses patched native Codex with scripted Responses streams. Both check low
reasoning effort on the test wires. This evidence is offline and does not
authorize dispatch or stand in for independent QA.

[`startPilotFixtureBridge`](./pilot-fixture-bridge.ts) is an internal loopback-only MCP fixture. It accepts a temporary checkout, explicit read, authored-path, and tool-call limits, and a fresh private SQLite lease outside the checkout. Its two tools read bounded text or replace an existing authored file only if both the candidate revision and file hash still match. Revocation rejects new calls and any requests still uploading their bodies.

The opt-in tool parity fixture passes a trusted `checkSnapshot` runner. This
adds `list_paths`, paged `read_file` (one-based lines, exclusive end), and
`run_check`, and supports existing UTF-8 files up to 64 KiB. Both the API
`MinimalExecutor` and native Codex use the same path allowlist, edit checks,
and revision-bound check feedback. The check receives immutable copies of the
authored files and must run against a separate offline checkout; the model
cannot choose an executable, arguments, or paths for the check. Fence
revocation cancels the check and suppresses late feedback. The offline
tool-parity rehearsal scripts oracle edits for both arms and independently
verifies their candidates. Its result is not a scored comparison.

[`fencePilotFixtureLease`](../persistence/pilot-fixture-lease.ts) fences an existing attempt after process loss without issuing new credentials. Its receipt records the last confirmed revision and withholds an evidence hash when a write may have happened without a committed revision. An existing lease file cannot be reused to start a bridge.

Run the credential-free fixture tests with `node --test execution/pilot-fixture-{bridge,acceptance}.spec.mjs persistence/pilot-fixture-lease.spec.mjs`. These fixtures do not authorize or isolate Codex and are not wired into the engine CLI or live routing.

The [opt-in governor recovery rehearsal](../testing/qualification/pilot-governor-recovery.spec.mjs) connects this fixture to the local governor pilot sources without changing package exports or enabling a route. On Linux with user systemd and cgroup v2 delegation, run it from the engine root:

```bash
GOVERNOR_ROOT=/absolute/path/to/model-usage-govenor
systemd-run --user --wait --pipe --collect \
  --unit="agent-sdlc-pilot-rehearsal-$$" \
  --property=Delegate=yes --property=RuntimeMaxSec=35s \
  --working-directory="$PWD" \
  --setenv=AGENT_SDLC_FIXTURE_GOVERNOR_ROOT="$GOVERNOR_ROOT" \
  -- "$(command -v node)" --test testing/qualification/pilot-governor-recovery.spec.mjs
```

The rehearsal launches only synthetic processes. The recovery case interrupts the owner after a bridge edit and verifies that a durable fence receipt releases capacity but not unresolved spend. The completion cases use the same completion claim against missing, partial, and complete test evidence. The serial case runs the API arm and its QA before Codex and its QA, then verifies matching candidate digests and one shared budget. [`verifyPilotFixtureCompletion`](./pilot-fixture-acceptance.ts) reuses the engine's authored-file check, verification runner, and execution-backed AC validator. Ordinary unit runs skip the delegated rehearsal.

The [graph delivery fixture](../workflow/pilot-fixture-delivery.spec.mjs) verifies a bridge-edited candidate through engine review and preflight, using real local tests, a synthetic critic, and a fixture host preflight report. It journals the attempt binding before edits and records a synthetic settled receipt against the measured parent and child trees. [Pilot lineage](../review/pilot-author-lineage.ts) derives the QA exclusions by walking from the exact candidate back to the approved base tree. It keeps earlier authors on that ancestry, ignores discarded branches, and blocks on unresolved attempts or inconsistent receipts. Green preflight and distinct QA can reach `READY_FOR_GIT_APPROVAL` without advancing the fixture repository's HEAD.

The [dispatch guard](../workflow/pilot-dispatch-guard.ts) recomputes the offline preview bindings from the run's approved draft, authorization, stored obligations, and plan. A marked plan cannot fall through to ordinary plan review, worktree setup, or implementation even when the hashes match. Neither fixture activates a live pilot route.

The [Codex startup preflight](../testing/qualification/codex-launch-preflight.spec.mjs) can check a pinned native binary under Bubblewrap without credentials or network access:

```bash
AGENT_SDLC_FIXTURE_CODEX_BINARY=/absolute/path/to/native/codex \
AGENT_SDLC_FIXTURE_CODEX_SHA256='approved-sha256' \
AGENT_SDLC_FIXTURE_CODEX_VERSION=0.178.0 \
node --test testing/qualification/codex-launch-preflight.spec.mjs
```

Replace `approved-sha256` with the expected SHA-256 before running. The check covers version, flag parsing, an isolated network namespace, and read-only fixture mounts. It does not start a turn or qualify approval behavior, MCP discovery, or the live egress policy.

To qualify the [governed native turn](../testing/qualification/codex-native-turn.spec.mjs), use user systemd with cgroup v2 delegation and Bubblewrap. Supply the approved SHA-256 of `codex-code-mode-host` beside the native binary and a local governor source checkout:

```bash
AGENT_SDLC_FIXTURE_CODEX_BINARY=/absolute/path/to/native/codex \
AGENT_SDLC_FIXTURE_CODEX_SHA256='approved-codex-sha256' \
AGENT_SDLC_FIXTURE_CODEX_HOST_SHA256='approved-code-mode-host-sha256' \
AGENT_SDLC_FIXTURE_CODEX_VERSION=0.178.0 \
AGENT_SDLC_FIXTURE_GOVERNOR_ROOT=/absolute/path/to/model-usage-govenor \
node --test testing/qualification/codex-native-turn.spec.mjs
```

The fake Responses server scripts discovery, a scoped MCP edit, and denied shell, escalation, ambient MCP, and direct edit requests. Only `read_file` and `propose_edit` on the fixture server are preapproved; global approvals stay at `never`. Codex has a loopback-only network namespace and private socket relays to the two fixture endpoints. The checkouts, candidate, and parent credential sentinels are outside its sandbox. Every Responses request checks that the governor recorded the joined process and is holding the reservation. After fencing the bridge and proving the cgroup empty, the governor settles synthetic usage, rejects an over-budget attempt, and refuses to relaunch the same operation. The engine verifies the fenced candidate with real tests. This does not qualify production egress, live credential handling, or live model behavior.

With the patched model-observation build pinned and `AGENT_SDLC_FIXTURE_CODEX_MODEL_IDENTITY=1`, the suite also runs an offline identity smoke pair. It sends a synthetic prompt with `low` reasoning effort on both routes, checks the effort on the outgoing requests, and compares provider-reported fixture IDs on the two settled operations after reopening the shared ledger. The Codex probe has no candidate checkout or MCP bridge; intrinsic CLI tools may still be advertised, but the scripted provider invokes none. This is not a production smoke entry point or evidence of live model parity.

The same command runs the activation rehearsal. One manifest binds two synthetic runs to one governor budget. The API arm sends the base brief and pinned source from the read allowlist to a fake adapter, validates its structured edit proposal, and applies it through the fixture bridge. The Codex arm applies matching edits through the isolated native process. The graph checks real JUnit obligation evidence, runs independently routed synthetic QA at the slice and final checkpoints, and stops both arms at `READY_FOR_GIT_APPROVAL` with matching candidates and unchanged Git refs. An activated, accepted slice may resume graph bookkeeping only if all tasks are already complete; it cannot dispatch unfinished tasks. This is a fixture, not a live activation entry point.

The activation test prints an `offline-activation-rehearsal` JSON receipt (use `--test-name-pattern='offline activation drives'` to run only this case). It includes planning and policy hashes, candidate-bound evidence, QA operation IDs, and each shared-budget settlement. The receipt excludes prompts, source, paths and credentials, labels billing as unconfirmed, and marks the result `scoreable: false`; it is not a host comparison report.

## Approved command evidence API

`executeEvidence` accepts the versioned contracts from `policy/contracts/quality-schema.ts`.
The engine supplies an authorized worktree registry id, target package, exact command
allowlist, frozen adapter binding hash, fresh absolute operation-artifact directory,
and `observeSource()` returning the actual Git tree, complete source digest, and
preparation hash. Source observation must include unauthorized untracked source;
exclude only explicitly approved generated outputs. Runtime environment inputs are
explicitly supplied through `context.environment`, never inherited.

`host/evidence-source.ts` provides `createEvidenceSourceObserver({worktreeDir,
sourceTreeSha, generatedOutputs, preparation, gitCli?})`. Its private Git index
captures tracked and all nonignored untracked regular-file bytes and executable
modes without touching the actual index or running host clean filters. Only exact
declared generated files/directory prefixes are excluded; their baseline tree
entries remain frozen. Use the initial observation's `treeSha` and `sourceHash`
when binding the request, rather than a delta tree containing mutable outputs.
Preparation is independently hashed from the frozen baseline/output declaration,
`preparation.configuration` (hydration, runtime version, environment), and the
verified byte hashes of `preparation.files`. Changed preparation inputs fail closed.
Evidence runs through the bounded command runner; synchronous `execCli` is for Git and preparation only.

The injected spawn receives exact argv with `shell: false`, one JSON stdin request,
and bounded stdout/stderr. The host returns exactly one JSON report; opaque unit or
browser raw reports belong in bounded, regular, non-symlink artifacts. The engine
verifies byte hashes for bundle/dependency/configuration inputs before and after
execution, exact case/file/obligation mappings, capability qualification, clean
attempt histories, report/artifact limits, and unchanged source/preparation.
Exit status or stderr alone is never acceptance evidence.
Set `context.executionDurationCeilingMs` to the remaining persisted execution-duration
budget. It must be a positive safe integer and can only narrow the frozen adapter
timeout; exhausted or malformed ceilings reject before reservation or spawn.

Create the persistence collaborator with `createEvidenceRecordStore(runtimeStore, request)`.
It reserves the execution budget and invocation atomically before spawn, then
atomically charges duration and publishes the invocation, engine-created receipt,
report and source observations. The caller initializes the finite policy budget
and registers the worktree with its matching candidate binding hash first.
Persistence failures propagate; missing completion cannot pass. Completed
matching successful operations reuse their durable receipt without respawning,
after current source, frozen inputs and artifacts are rechecked. Conflicting ids,
unfinished operations, and failed receipts cannot be replayed as success; any
authorized infrastructure retry needs a fresh charged operation with `retryOf`.

Task, slice and final callers retain checkpoint scheduling and QA responsibility:
only a `passed` receipt discharges the requested obligations. This API provides no
host adapter discovery, framework parsing, preparation bypass, or execution approval.
Source-identity mismatches reject the evidence with `REPORT_SOURCE_MISMATCH`.
Validated, bounded expected-versus-observed details accompany the failed invocation
and checkpoint feedback, including the final failed attempt. They are separate from
assertion failure messages, do not credit another source, and do not add retries.
Offline qualification shapes are exercised in `host/evidence-port.spec.mjs`; no
real host adapters or browser dependencies are installed by the engine.

## Core Invariants

1. **Boundary-Governed Minimal Executor (`minimal-executor.ts`):**
   - `minimal` is the only valid executor (`--executor minimal` or `AGENT_SDLC_EXECUTOR=minimal`; omitting both defaults to `minimal`, while `controlled` or any other value fails closed with `INVALID_INPUT` before run creation).
   - Follows *"Loose in the Middle, Tight at the Boundaries"*: the model receives discrete tool schemas and raw secret-redacted `stdout`/`stderr` diagnostics without regex error interceptors or synthetic micro-turn state machines.
   - Maintains a compact working-set prompt (collapsing superseded `read_file` outputs and summarizing authored file hashes), preserves `toolCalls` across outer verification attempts, and requests an informational `AUDIT_REQUIRED` self-audit after verification and acceptance-evidence checks pass.
   - Missing authored files, failed verification, and failed acceptance/checkpoint evidence share the initial attempt plus at most two autonomous repair attempts. An `auditRequired` result cannot bypass that allowance. Human-approved corrections use their explicit one- or two-iteration cap instead; a clean, unchanged self-audit consumes no repair attempt and never replenishes either allowance.
   - Calls `governor.assertCanReserve` prior to each model dispatch. Honours `AGENT_SDLC_PREFERRED_ROUTES` and `AGENT_SDLC_MAX_ROUTE_FAILOVERS=0`.

2. **Strict Read/Write Path Containment (`tools.ts`, `tool-path-guards.ts`):**
   - Package tasks may read within `targetPackage` for local patterns, but mutations (`write_file`, `replace_in_file`, `replace_snapshot_range`, `delete_file`) are strictly confined to the task's exact authored paths under `allowedPathPrefixes` with `realpath` traversal defenses. Edits stay on authored paths. delete_file may also target removedPaths.
   - Model tools cannot edit `pnpm-lock.yaml` directly; declared dependency mutations must edit the authorized `package.json`, after which `task-executor.ts` (`checkAndRefreshManifest`) refreshes and stages `pnpm-lock.yaml`.
   - When an authored test file is identified, an allowlisted targeted test command runs as a mandatory intermediate gate before the full declared task verification command.

3. **Execution-Backed Acceptance Criteria & Human Intent Oracles (`ac-coverage.ts`):**
   - Every frozen `AC-NN` (and `Cases: AC-NN.1; AC-NN.2` sub-oracle) must be cited by an asserting test (`@ac AC-NN` on the test or enclosing `describe(...)`, plus `@case AC-NN.N` for cases, including `it.each` / `test.each` rows) that executes and passes in machine-readable JSON or TAP test runner output after the latest mutation. JSON reporters that name test files scope matching to the cited file (absolute reporter paths match worktree-relative citations on a path-segment boundary); TAP does not name files for passing tests, so it matches by title only and the bound report records `executionEvidenceMatching: 'title'`. Before the build and test command, whenever a completion validator carries a static coverage check (any task with acceptance criteria and authored tests, with or without a checkpoint policy), the minimal executor runs it; a static miss skips the command and consumes one normal attempt, like missing authored files. The coverage report also lists `noopAssertionTests`: approved citations whose test asserts only literals (`expect(true)`) or existence (`toBeDefined()`). It is a warning and never changes `pass`; promotion to an error waits for a clean reliability corpus.
   - **Human-Owned Intent Oracles (`*.oracle.spec.ts(x)`):** Pre-existing oracle files in `baseCommitSha` and oracles frozen on `oracleSnapshot` after implementation are immutable; any edit or deletion escalates immediately with 0 autonomous repairs (`isOraclePath`).

4. **Verification Preparation Gate (`verification-preparation.ts`):**
   - `runVerification` calls the task's preparation hook before every verification invocation (declared commands and acceptance evidence form one group). The hook reads the host profile from the execution worktree, fails closed with `AUTHORIZATION_INVALID` when it differs from the authorized policy or the frozen selection, and runs the selected builds unconditionally with the role-command timeout.
   - Build failure, timeout, interruption, a missing declared output, or an undeclared source change stops verification before any consumer command (`reason: preparation-<reason>`) and counts as a failed attempt under the normal repair budget.
   - Evidence (policy and selection hashes, candidate source digest, ordered argv, exit status/signal, timestamps; no environment data) is written as a `verification-preparation` artifact plus a `VERIFICATION_PREPARED` event, and surfaces in `status.json` under `verification.preparation`. The candidate digest excludes declared outputs, so permitted `dist` writes do not invalidate it, and any later source change does.
   - Model-invoked `run_allowlisted_command` calls are exploratory: after allowlist validation, the task's builds run before the first such command and again only when the candidate digest changed (`exploratoryPreparationGuard`). A failed build is returned to the model as ordinary command output (the command does not run). These records carry `purpose: 'exploratory'`, are excluded from `status.json`, and never count as evidence.

5. **Failure Traces (`non-progress-trace`):**
   - Terminal implementer failures write a redacted `non-progress-trace` artifact (up to 256 KiB) referenced at `error.metadata.traceArtifact`, capturing `failureClass`, `runCounters`, `wasteSummary`, `failureFingerprint`, and per-step actions, schema restrictions, and diagnostics.
   - Inspect traces via `agent-sdlc-trace --run <run-id> [--json]` or `--fingerprints [--json]`.
