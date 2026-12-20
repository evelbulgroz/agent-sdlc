import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RepositoryModelGovernor } from '../../../adapters/model-governor.ts';
import { computeWorktreeDigest } from '../../../execution/minimal-verification.ts';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { makeConnectFixture } from './codex-connect-fixture.mjs';
import { executeNativeFixture, nativeFixtureLaunchHash } from './codex-native-owner.mjs';
import { responsesFixtureTurnCount } from './codex-responses-fixture.mjs';
import { apiProposalSchema, applyApiProposal } from './pilot-api-proposal.mjs';
import { loadGovernorPilot, segmentFixture } from './pilot-recovery-owner.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const [arm, apiRoot, codexRoot, stateRoot, base, deadline, governorRoot, binary, version, binaryHash, hostHash] = process.argv.slice(2);
assert.ok(['api', 'codex'].includes(arm));
assert.match(base ?? '', /^[a-f0-9]{40}$/u);
for (const root of [apiRoot, codexRoot, stateRoot, governorRoot]) assert.equal(fs.realpathSync(root), root);
const worktrees = [apiRoot, codexRoot].map(root => path.join(root, 'tree'));
const git = (dir, args) => execFileSync('/usr/bin/git', ['-C', dir, ...args], { env: {} });
const roots = [apiRoot, codexRoot];
const markers = roots.map((root, index) => {
	assert.equal(git(worktrees[index], ['rev-parse', 'HEAD']).toString().trim(), base);
	const marker = JSON.parse(fs.readFileSync(path.join(root, 'hydration-tree.json'), 'utf8'));
	assert.match(marker.fingerprint, /^[a-f0-9]{64}$/u);
	assert.ok(marker.stepsCompleted.includes('impact-build'));
	return marker.fingerprint;
});
assert.equal(markers[0], markers[1]);
const diff = dir => digest(git(dir, ['diff', '--binary', 'HEAD', '--']));
const originalDiffs = worktrees.map(diff);
const [apiTree, codexTree] = worktrees;
const policyRel = '.agents/model-usage-policy.json';
const policyPath = path.join(apiTree, policyRel);
for (const tree of worktrees) {
	assert.equal(digest(fs.readFileSync(path.join(tree, policyRel))), digest(git(tree, ['show', `${base}:${policyRel}`])));
}

const governor = await loadGovernorPilot(governorRoot);
const { pilotEffectivePolicyHash } = await import(pathToFileURL(path.join(governorRoot, 'governor.ts')).href);
const model = 'gpt-6.2-sol';
const member = { phase: 'implementation', profile: 'agent-sdlc-default' };
const api = { ...member, runId: 'hydrated-api-fixture', routeId: 'openai-compatible-quality', mode: 'api-call' };
const codex = { ...member, runId: 'hydrated-codex-fixture', routeId: 'codex', mode: 'cli-segment' };
const scopeId = 'offline-hydrated-launch-fixture';
const deadlineAtMs = Number(deadline);
const prefix = 'pilot-launch-fixture';
const note = `${prefix}/note.txt`;
const before = 'offline fixture original\n';
const after = 'offline fixture updated\n';
const worktreeDir = arm === 'api' ? apiTree : codexTree;
const ledger = governor.ModelUsageLedger.forPilot({ stateRoot });
let apiCalls = 0;
const executeOptions = {
	stateRoot, policyPath, localPolicyPath: null,
	adapters: new Map([[api.routeId, { routeId: api.routeId, async execute({ prompt }) {
		apiCalls++;
		assert.equal(arm, 'api');
		const active = ledger.inspect(scopeId).attempts.at(-1);
		assert.equal(active.request.operationId, 'hydrated-api-operation');
		assert.equal(active.launch.kind, 'api-call');
		const input = JSON.parse(prompt);
		assert.deepEqual(input, { path: note, content: before, expectedFileHash: digest(before) });
		return { status: 'succeeded', output: { summary: 'Updated the fixture note.', edits: [{ ...input, content: after }] },
			usage: { promptTokens: 12, completionTokens: 4, source: 'provider' } };
	} }]]),
};
const registration = {
	scopeId, deadlineAtMs, ceilingMicrousd: 100_000, policyHash: pilotEffectivePolicyHash(executeOptions), members: [api, codex],
};
const registrationHash = ledger.register(registration);
if (arm === 'api') {
	const network = JSON.parse(execFileSync('/usr/sbin/ip', ['-j', 'link'], { encoding: 'utf8' }));
	assert.deepEqual(network.map(link => link.ifname), ['lo']);
	assert.equal(ledger.inspect(scopeId).attempts.length, 0);
	for (const tree of worktrees) {
		fs.mkdirSync(path.join(tree, prefix));
		fs.writeFileSync(path.join(tree, note), before, { flag: 'wx' });
	}
} else {
	const { attempts, accounting } = ledger.inspect(scopeId);
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0].request.runId, api.runId);
	assert.equal(accounting.heldMicrousd, 0n);
	assert.equal(fs.readFileSync(path.join(apiTree, note), 'utf8'), after);
	assert.equal(fs.readFileSync(path.join(codexTree, note), 'utf8'), before);
}

let fence;
let egress;
if (arm === 'api') {
	const port = new RepositoryModelGovernor({
		governorPath: path.join(governorRoot, 'governor.ts'), executeOptions,
		pilotApi: { scopeId, registrationHash, routes: [memberRoute(api)] },
	});
	const content = fs.readFileSync(path.join(worktreeDir, note), 'utf8');
	const response = await port.execute({
		schemaVersion: '1.0.0', consumer: 'agent-sdlc', runId: api.runId, profile: api.profile,
		operationId: 'hydrated-api-operation',
		attribution: { phase: api.phase, taskId: 'fixture-probe', nodeId: 'fixture', generation: 1, nodeAttempt: 1 },
		prompt: JSON.stringify({ path: note, content, expectedFileHash: digest(content) }),
		structuredOutputSchema: apiProposalSchema, requestedLimits: { maxCompletionTokens: 512 },
		routingConstraints: { requiredCapabilities: ['structured-output'] },
	});
	assert.equal(response.route.model, model);
	assert.equal(apiCalls, 1);
	const { attemptId } = ledger.inspect(scopeId).attempts.at(-1);
	({ fence } = await applyApiProposal({
		worktreeDir, output: response.output, lease: { leaseFile: path.join(stateRoot, 'bridge-api.sqlite'), attemptId },
		manifest: { readablePaths: [note], planning: { allowedPathPrefixes: [prefix], authoredPaths: [note] } },
	}));
	assert.equal(fs.readFileSync(path.join(codexTree, note), 'utf8'), before);
} else {
	const codeModeHost = path.join(path.dirname(binary), 'codex-code-mode-host');
	for (const [file, hash] of [[binary, binaryHash], [codeModeHost, hostHash]]) {
		assert.ok(fs.lstatSync(file).isFile());
		assert.equal(digest(fs.readFileSync(file)), hash);
	}
	const pins = { binary, codeModeHost, version, binaryHash, hostHash };
	const hiddenPaths = [...roots, ...worktrees, stateRoot];
	const connectFixture = await makeConnectFixture(stateRoot, governorRoot, responsesFixtureTurnCount(1));
	const launchConfigHash = nativeFixtureLaunchHash(pins, hiddenPaths, connectFixture);
	const candidateBindingHash = sha256({ hydration: markers[1], candidate: computeWorktreeDigest(worktreeDir, [note]) });
	const segment = segmentFixture();
	const result = await executeNativeFixture({
		pins, governor, ledger, scopeId, segment, model, launchConfigHash, candidateBindingHash,
		worktreeDir, hiddenPaths, connectFixture, edits: [{ path: note, before, after }], readablePaths: [note], allowedPathPrefixes: [prefix],
		admission: {
			...codex, registrationHash, deadlineAtMs, operationId: 'hydrated-codex-operation', estimatedMicrousd: 1200,
			inputHash: governor.codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash),
		},
	});
	assert.deepEqual(result.denials, ['shell', 'approval', 'ambient-mcp', 'direct-edit']);
	assert.equal(result.egress.closedBeforeSettlement, true);
	egress = result.egress;
	fence = result.fenced;
}

function memberRoute({ phase, profile, routeId }) {
	return { phase, profile, routeId };
}

assert.equal(fs.readFileSync(path.join(worktreeDir, note), 'utf8'), after);
assert.deepEqual(worktrees.map(diff), originalDiffs);
const { attempts, accounting } = ledger.inspect(scopeId);
assert.deepEqual(attempts.map(({ request }) => request.mode), arm === 'api' ? ['api-call'] : ['api-call', 'cli-segment']);
assert.equal(accounting.heldMicrousd, 0n);
assert.equal(accounting.reservedMicrousd, 0n);
assert.match((await fence).evidenceHash, /^[a-f0-9]{64}$/u);
for (const attempt of attempts) {
	assert.equal(attempt.usage?.kind, 'complete');
	assert.match(attempt.quiescenceHash, /^[a-f0-9]{64}$/u);
	assert.ok(attempt.usage.estimatedMicrousd > 0 && attempt.usage.estimatedMicrousd <= attempt.request.estimatedMicrousd);
}
console.log(JSON.stringify({
	kind: 'offline-hydrated-launch-fixture', scoreable: false, arm, base, hydrationFingerprint: markers[0],
	registrationHash, heldMicrousd: '0', egress,
	operations: attempts.map(({ request, usage, quiescenceHash }) => ({
		mode: request.mode, estimatedMicrousd: usage.estimatedMicrousd, quiescenceHash,
	})),
}));
