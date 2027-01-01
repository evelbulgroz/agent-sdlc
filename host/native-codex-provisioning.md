# Native Codex provisioning and rehearsal

Companion to [Implementation route capabilities](implementation-routes.md).

## Provisioning the native CLI from a trusted host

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

## Native Codex rehearsal status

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
