# Implementation route capabilities

The optional `implementationRoutes` field in `.agents/sdlc-host.json` requires
host schema `1.7.0`. It is a closed object with `schemaVersion: "1.0.0"` and
`routes`, an array of 1–32 entries. An absent field means the host has not opted
in. Route capabilities are never inherited from a fallback host profile.

| Route field | Contract |
|---|---|
| `routeId` | Unique, exact governor route ID. No aliases or wildcards. |
| `profile` | Governor implementation profile. It must not be `agent-sdlc-default` or `critic-review`. |
| `transport` | `api-call` or `cli-segment`. |
| `runtimeDigest` | Expected governor-issued runtime digest, 64 lowercase hexadecimal characters. |
| `credential` | `{ "mode": "dedicated-api-key", "slot": "<local-slot-name>" }`. The slot names a local credential binding; do not put a key value, environment map, or session token in this file. |
| `maxCostCeilingMicrousd` | Maximum operator-approved run ceiling, in positive integer micro-USD. For a CLI segment the accounting is estimated, not a hard billing cap. |
| `dataScope.readablePaths` | Sorted unique, exact repository-relative paths. No traversal, globs, secret or excluded paths, or symlink escapes. |
| `dataScope.artifactKinds` | Sorted unique artifact kind IDs. Approval must supply the specific artifact digests. |
| `dataScope.checks` | Sorted by unique `checkId`, with a positive integer `maxOutputBytes` per check. IDs do not authorize free-form commands. |
| `checkCommands` | Optional sorted array of `{ "checkId": "unit", "argv": ["pnpm", "run", "test:unit"] }`. Each ID must occur in `dataScope.checks`. An ID without a command registration is not eligible for a pinned task. |

Each scope array may be empty. An approval can narrow these lists or lower a
check-output limit or cost ceiling; it cannot broaden them. The host record
neither enrolls a governor route nor grants run authority. Governor policy,
operator approval, and task eligibility remain separate checks.

The registry only resolves check IDs declared by frozen tasks and allowed by
the approval. Commands must also pass the engine's existing command allowlist.
A filtered command must target the task's exact package: either its approved
workspace package name or a literal `./` package path. The resolved output
limit is the operator-approved limit, not the host maximum. Changing a
registered command changes the capability digest. Qualification does not run
any of these commands.

`agent-sdlc shell start --goal-file <path> --implementation-route <route-id>`
previews the selected capability in the usual specification brief. The brief
hash binds the exact capability, but preview is not approval and does not
contact the governor. Pinned dispatch remains disabled: confirming a preview
does not create a run or fall back to the unpinned route. Omitting the flag
preserves ordinary API selection.

With a trusted runtime connection supplied by an embedding caller, the same
shell flow can initialize a pinned run for offline qualification. The brief
then binds the exact goal, host capability, and version `2.0.0` task manifest.
Start checks those inputs again before initializing and records the selection
in the initial event, without recording the credential slot or granting
authorization. A selected run cannot replace its manifest or switch to
unpinned authorization; advancing it also requires the trusted connection.

For an internally initialized pinned run with a trusted governor connection,
the authorization card yields an `answer` continuation. `shell watch` does not
approve it, and direct `authorize` cannot substitute for the reply. Submit
`shell reply --run <run-id> --response-file <path>` with a JSON object containing
`schemaVersion: "1.0.0"`, the card's exact `interruptId` and `stateHash`, and an
`envelope` holding the version `2.0.0` authorization for that route. The engine
records the response before accepting the approval. Registration at the frozen
plan still stops before workspace creation or pinned task dispatch.

The offline API admission check compares the immutable candidate tree to the
prepared task parent before asking the governor about cost. Only declared,
approved text edits are eligible; a replacement cannot change file mode, and
a create can only add a regular non-executable text file. Admission binds both
trees and rejects capability or candidate drift during assessment.

The shared pinned task brief carries the approved specification context,
assigned case IDs and test paths, edit declarations, named check IDs, and
exact file snapshots from the immutable candidate. Additional context paths
must be approved exact paths within task scope. The brief rejects sensitive,
unreadable, or oversized inputs rather than dropping required context. The
offline API admission check requires the whole brief, not an excerpt.

Pinned task preparation verifies the parent tree by replaying the current
eligible predecessor revisions from the approved base. An enabling slice must
be verified and other predecessor slices must be accepted for those exact
revisions. Switching a selected revision fences the brief, candidate tools,
and API admission even when the resulting tree is byte-identical.

The scoped candidate tool port lists approved exact paths, pages immutable
text, and stages an edit only against the expected tree revision and blob
preimage (or proven absence). Staging writes Git objects through a temporary
index, not the checkout or its index. A returned proposal does not advance
the authoritative revision. This port does not launch a CLI or run commands.

The loopback bridge advertises `run_check` only when a trusted embedding
provides an isolated runner. A call names a frozen check ID and the exact
candidate revision, never arbitrary argv. The runner receives a disposable
snapshot made from immutable Git blobs, without the checkout, Git metadata,
or excluded credential paths. Output is returned only within the approved
byte limit and after revision, lease, and credential-pattern checks. The
runner must honor cancellation and prove its descendants have stopped before
settling. The installed CLI does not supply this runner yet.

The same isolated runner proves each registered check on the base snapshot
before a segment is admitted, and again on the candidate. The sandbox mounts
the snapshot, Node, pnpm, and `/bin/sh`, with no `bash`, no host
`node_modules`, and no network. Register a check argv that runs under those
limits (for example `node --test` on the task's spec files) and exits `0` on
the base tree. A check that needs `bash` or installed packages fails the base
probe and halts the run before any Codex segment (`PINNED_CHECK_BASELINE_FAILED`).

The offline segment handoff records the exact request and lease digests before
asking the governor to execute. It forwards a completion only after governor
readback agrees with the result and the engine's durable drain receipt matches
the retained candidate. A durable verification-input receipt binds that
completion to the exact Git delta and retained edit evidence. The engine can
reopen the receipt and rederive those inputs while the same task and attempt
remain current, without relaunching the segment or marking the task verified.
An interrupted or mismatched handoff does not authorize a retry or promote
edits.

The engine can use that receipt to run the task's frozen verification command
through a trusted runner, independently of checks requested by Codex. It
reserves quality budget before execution and stores a passing receipt tied to
the candidate and command. The runner must mount the bounded, credential-filtered
source snapshot read-only and supervise all descendants. A failed or interrupted
verification cannot silently rerun.

A trusted embedded runtime can opt into `codexCandidateQualification` to exercise
the ordinary workspace and task nodes on the frozen plan's first independent
task. This path prepares an immutable Git candidate instead of creating or
hydrating an ordinary checkout. Without an isolated acceptance runner,
`shell watch` stops at `PINNED_QA_HANDOFF_PENDING` after the independent command
passes, leaving the task in progress. An interrupted or unclosed segment is
not relaunched. With the acceptance runner, the engine parses and scores the raw report
against exact test-file, criterion, and case identities. Reports for the wrong
file, missing evidence, and changed source do not pass. A bounded, verified
source snapshot is retained in the run so a reopened engine can validate
existing receipts without rerunning the adapter. Once all task obligations
pass, the engine replays the exact verified patch from the approved parent and
atomically selects the task revision with its verification receipts and
retained edit provenance. When that task is the entire slice closure, the
engine replays the closure from the approved base into a separate isolated
snapshot and runs the task and slice obligations at that checkpoint's binding.
It records a verified enabling checkpoint or a delivery slice awaiting review.
Failed slice evidence leaves the task selected but does not publish a closure.
Without a QA governor, the shell stops at `PINNED_QA_HANDOFF_PENDING`. A trusted
embedding can opt into a synthetic `qaGovernor` to send that exact slice
through the ordinary QA critic node and budget. The node verifies the retained
source and receipts, excludes OpenAI as the Codex author, and records the
synthetic result separately from live QA evidence. Rejected or unavailable
reviews halt; reopening can reuse an exact accounted review without dispatch.

A passing synthetic review stops at `PINNED_PREFLIGHT_HANDOFF_PENDING` unless
the embedding also supplies a trusted `preflightRunner`. In that case the
ordinary verifier node qualifies a complete single-task delivery slice. The
exit-only host verifier must exactly match a frozen approved named check, use
authorized `all` package coverage. Selected preparation prerequisites no longer deny the plan; their selection hash joins the plan hash. The engine
replays the candidate, checks acceptance citations and discharges, and admits
the verifier once on a separate credential-filtered source snapshot. It
rechecks source and records the qualification separately from production
verification. A passing qualification runs that verifier again on a fresh
snapshot. Exit 0 stores a canonical preflight binding. A separate final
critic review then reads that binding for the same tree and stops at
`GIT_APPROVAL` in `READY_FOR_GIT_APPROVAL`, with no Git commit. Status
projection reports preflight only at that readiness state. A failed or
interrupted command records no binding and is not redispatched.

### Linux check runners for embedded qualification

`createPinnedLinuxRunners` in `workflow/pinned-linux-runners.ts` supplies the
named check, verification, acceptance, and preflight ports. It runs commands
against the engine's read-only snapshots, with separate PID and network
namespaces, an empty environment apart from fixed runtime settings, no host
home, and bounded time, output, scratch space, and report size. Closing the
engine's control channel on cancellation or engine loss terminates the
namespace and its descendants. No unsandboxed fallback is available.

When the host declares a `verificationPreparation` prerequisite selected for the
task's package, the runners also mount it. The engine copies each
`dependencyPaths` directory from the primary checkout into a private per-run
view, binds it read-only under `/source`, binds each `runtimePaths` entry at its
own path, adds every declared directory named `bin` to `PATH`, and mounts each
`writablePaths` entry as a 64 MiB tmpfs. The host must install and build in the
primary checkout beforehand: the engine runs no install, build or prerequisite
argv on this route. The check cap rises from 30 s to 300 s only when mounts are
active (the preflight cap stays 30 s). A missing or unsafe dependency directory
stores `TASK_EXECUTION_FAILED` with `PINNED_PREPARATION_FAILED`. A candidate that
changes `pnpm-lock.yaml`, `pnpm-workspace.yaml`, the dependency fields of a
`package.json`, or a selected build's package stores `PINNED_LAYER_STALE`. A
dirty install is still mounted.

The runner makes a mount point in the snapshot for each `dependencyPaths` and
`writablePaths` entry because bwrap cannot create one under a read-only bind:
writable paths get a mount point in the snapshot that is removed after each execution.
The guarantee is that mount points created for prepared mounts are removed
after each execution, once the sandbox has settled, so a persistent acceptance
snapshot still matches its manifest. Pre-existing directories and non-empty
mount-point directories are left in place, so a command that wrote into the
snapshot is still rejected.

The acceptance runner receives the same mounts, and its cap also rises to 300 s
when they are active. Registrations that declare `pretest` steps remain
unsupported there.

Every pinned execution (check, verification, acceptance and preflight, with or
without mounts) also gets a private, read-only `/etc/hosts` (`localhost` for
`127.0.0.1` and `::1`) and `/etc/nsswitch.conf` (`hosts: files`), so loopback
names resolve while other names and outbound access stay unavailable. If the
files cannot be written, the run stores `PINNED_PREPARATION_FAILED` with
`preparationReason` `sandbox-etc-unavailable` and starts no command.

The runner requires Linux x64 or arm64 with the corresponding multiarch glibc
layout, `/usr/bin/bwrap`, `/usr/bin/prlimit`, and working user namespaces. For
`pnpm` checks, the embedding must supply an absolute `pnpmDirectory` for a
trusted installed distribution. Only its package metadata, `bin`, and
`dist` are exposed; package checks run offline without automatic installation.
This first runner is for dependency-free checks. Acceptance supports frozen
Node registrations using `{reportPath}` and no setup steps. The engine still
checks the identities and outcomes in the report. Launch with the same Node
binary that the evidence command resolves (for a bare `node`, put the
launcher's Node first on `PATH`). A mismatched registration stops before
Codex dispatch.

The standard ordinary-shell fixture uses these real runners with synthetic
Codex and QA governors. The opt-in fixture below uses native Codex instead.
Neither fixture enables reconciliation or Git delivery. A passing preflight
fixture records the canonical binding from the second isolated run only.

### Provisioning the native CLI from a trusted host

The stock executable does not auto-provision Codex. A trusted host launcher
can import `createNativeCodexCli` from `@evelbulgroz/agent-sdlc/native-codex`
and invoke the ordinary shell commands:

```js
import { createNativeCodexCli } from '@evelbulgroz/agent-sdlc/native-codex';

const cli = createNativeCodexCli({
  rootDir, policyPath, stateRoot, expectedPolicyDigest,
  codex, pnpmDirectory, signal, ledgerWrites: 'readers-upgraded',
});
const result = await cli(process.argv.slice(2));
process.exitCode = result.exitCode;
console.log(process.argv.includes('--json') ? JSON.stringify(result.result) : result.human);
```

The launcher supplies absolute host, governor policy, and governor state
paths. It supplies the governor's `CodexRuntimeConfiguration`, including the
dedicated credential **environment variable name**, never a key in the
configuration. Use the same qualified governor state root and policy for
ordinary model calls and Codex; policy overlays are disabled in this
launcher. `expectedPolicyDigest` is the governor's effective policy digest
from qualification of that exact installation and model. The ledger opt-in
asserts that all readers of that state root are upgraded. Use an isolated
canary state root, not a shared root with unverified readers.

The launcher does not authorize a run. Pass the ordinary `shell start`,
`shell watch`, and `shell reply` arguments to that function. The command
sequence, including brief confirmation and the authorization reply, is in
[`cli/README.md`](../cli/README.md#opt-in-codex-implementation-route). Registration admits only the current frozen intent and
checks pre-freeze ledger operations against engine evidence. No synthetic QA
is provisioned by this launcher. Set `enableGovernedQa: true` to opt in to governed review on the registered
`critic-review` profile: one slice review, then one final review after
canonical preflight. The profile needs an eligible route independent of
OpenAI. The engine binds each review to the immutable checkpoint, exact
request, excluded author vendor, and settled governor usage before accepting
a verdict. A slice PASS does not approve Git delivery. When the launcher's
trusted preflight runner is present, qualification replays the candidate and
records `synthetic: false` with the QA governor proof. A passing qualification
then runs the verifier again. Exit 0 stores a canonical binding
(`canonical: true`). The final review stops the shell at `GIT_APPROVAL` in
`READY_FOR_GIT_APPROVAL` with no Git commit. Without the runner, the shell
stops at `PINNED_PREFLIGHT_HANDOFF_PENDING`. Without the QA opt-in, the
launcher stops at the QA handoff.

While the original approval and implementation state are still current,
ordinary `resume` can reconcile an interrupted Codex operation. It requires
the persisted intent, exact governor operation, process closure, and matching
local bridge drain. It records the remaining financial hold, does not
relaunch Codex or accept the interrupted candidate, and stops `shell watch`.
Missing evidence or an expired approval fails closed; this path does not
release holds or authorize a retry.

### Native Codex rehearsal status

The opt-in `preflight (native-codex)` test starts `shell watch` from a seeded,
approved frozen plan. It uses the Codex 0.178.0 installation with model
observation support, `gpt-5.5`, and governor 1.4.0-rc.3 with a loopback TLS
Responses fixture, a synthetic credential, and synthetic QA.

Codex uses client-side tool search to discover the exact MCP namespace before
making two scoped edits and running one named check. The fixture verifies
complete identity and usage accounting, process and bridge closure, and the
ordinary shell stop at `GIT_APPROVAL` after independent verification,
acceptance, synthetic QA, pinned qualification, the second isolated verifier
run, and a separate final review. Reopening does not redispatch or commit.
Completion records reconciliation of that replayed tree, the passing
post-implementation command, and the implementer operation from the closed
segment. The operation is synthetic only when the segment evidence says so.
This does not prove live model behavior or calibrate a paid reservation.

The `preflight (native-codex-qa)` case uses the real API governor and ledger.
The critic profile keeps its published route order and enables only
`xai-grok-quality` (`grok-4.7`, canonical vendor `xai`) among tier-3 routes.
That identity is read from the policy before the scripted verdict. The verdict
is `{ status: "PASS", findings: [] }` and carries no vendor. The settled QA
operation is separate from the Codex segment and from the later pinned
preflight qualification. Its request hash matches the handoff for the selected
candidate tree, and a changed candidate or ledger request hash is rejected.
The qualification carries `synthetic: false` and the same governor proof hash.
The second verifier run stores the canonical binding for that same candidate.
A second critic operation, distinct from the slice review, reads that binding
and the shell stops in `READY_FOR_GIT_APPROVAL` at `GIT_APPROVAL` with no Git
commit. A sealed approval does not reopen the critic or the verifier.

The `preflight (native-codex-recovery)` case withholds the initial drain
acknowledgement after native dispatch. A later ordinary `resume` reopens
engine and governor state and verifies both closure proofs. The fixture
checks that the financial hold remains, the candidate is not selected,
and subsequent resumes do not launch or settle the segment again. This
exercises recovery of a persisted held operation, not abrupt host death.

For comparison, the same Codex binary's `gpt-6.2-sol` catalog selects
Responses Lite and `code_mode_only` despite `features.code_mode=false`.
The MCP handshake succeeded, but the model request did not expose the bound
bridge tools. That pairing is not qualified for this route.

On a Linux host with a user systemd instance, set `SDLC_TEST_CODEX_INSTALLATION`
and `SDLC_TEST_PNPM_DISTRIBUTION` to the absolute paths of the qualified
installation and pnpm distribution. From the package root, run:

```bash
systemd-run --user --wait --pipe --collect \
  --unit="sdlc-native-rehearsal-$(date +%s)-$$" \
  -p Delegate=yes -p UMask=0077 -p RuntimeMaxSec=180 --working-directory="$PWD" \
  /usr/bin/env -i PATH=/usr/bin:/bin \
  SDLC_TEST_CODEX_INSTALLATION="$SDLC_TEST_CODEX_INSTALLATION" \
  SDLC_TEST_PNPM_DISTRIBUTION="$SDLC_TEST_PNPM_DISTRIBUTION" \
  "$(readlink -f "$(command -v node)")" --test \
  --test-name-pattern='preflight \(native-codex(-qa|-recovery)?\)' workflow/qualify-frozen-route.spec.mjs
```
