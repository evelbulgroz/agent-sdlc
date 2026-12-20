import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RepositoryModelGovernor } from '../../adapters/model-governor.ts';
import { startPilotFixtureBridge } from '../../execution/pilot-fixture-bridge.ts';
import { verifyPilotFixtureCompletion } from '../../execution/pilot-fixture-acceptance.ts';
import { fencePilotFixtureLease } from '../../persistence/pilot-fixture-lease.ts';
import { pilotOperationId } from '../../review/pilot-author-lineage.ts';
import { acceptanceCriteria, bridgeBinding, loadGovernorPilot, notePath, segmentFixture, testPath } from './fixtures/pilot-recovery-owner.mjs';

const governorRoot = process.env.AGENT_SDLC_FIXTURE_GOVERNOR_ROOT;
const ownerScript = fileURLToPath(new URL('./fixtures/pilot-recovery-owner.mjs', import.meta.url));
const qualification = {
	skip: !governorRoot && 'requires the local governor pilot sources and an exclusive delegated cgroup',
	timeout: 25_000,
};

function delegatedRehearsalRoot() {
	const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
	assert.match(cgroup, /^0::\/.*\/agent-sdlc-pilot-rehearsal-\d+\.service$/,
		'Run the rehearsal in its own delegated user systemd service');
	return path.join('/sys/fs/cgroup', cgroup.slice(3));
}

async function until(description, check) {
	const deadline = AbortSignal.timeout(5000);
	do {
		const value = check();
		if (value) return value;
		await sleep(20);
	} while (!deadline.aborted);
	throw new Error(`Timed out waiting for ${description}`);
}

async function setup(t, pair = false) {
	assert.ok(path.isAbsolute(governorRoot));
	const delegatedRoot = delegatedRehearsalRoot();
	const governor = await loadGovernorPilot(governorRoot);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-governor-rehearsal-'));
	const stateRoot = path.join(root, 'state');
	const artifactRoot = path.join(root, 'artifacts');
	const worktreeDir = path.join(root, 'checkout');
	const cleanup = [];
	t.after(async () => {
		try {
			for (const finish of cleanup) await finish();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	for (const dir of [stateRoot, artifactRoot, path.join(worktreeDir, 'src')]) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	fs.writeFileSync(path.join(worktreeDir, notePath), 'original\n');
	const ledger = governor.ModelUsageLedger.forPilot({ stateRoot });
	const scopeId = 'offline-rehearsal';
	const member = { runId: 'fixture', phase: 'implementation', profile: 'fixture', routeId: 'codex', mode: 'cli-segment' };
	const deadlineAtMs = Date.now() + 20_000;
	const apiRoute = 'openai-compatible-quality';
	const qaRoute = 'xai-grok-quality';
	const apiMember = { runId: 'fixture-api', phase: 'implementation', profile: 'agent-sdlc-default', routeId: apiRoute, mode: 'api-call' };
	const reviewer = { ...apiMember, phase: 'qa', profile: 'critic-review', routeId: qaRoute };
	const options = { stateRoot, policyPath: path.join(governorRoot, 'policy/default-policy.json'), localPolicyPath: null, adapters: new Map() };
	const governorPath = path.join(governorRoot, 'governor.ts');
	const policyHash = pair ? (await import(pathToFileURL(governorPath).href)).pilotEffectivePolicyHash(options) : 'a'.repeat(64);
	const members = pair ? [apiMember, member, reviewer, { ...reviewer, runId: member.runId }] : [member];
	const ceilingMicrousd = pair ? 100_000 : 100;
	const registrationHash = ledger.register({ scopeId, members, policyHash, ceilingMicrousd, ...(pair && { deadlineAtMs }) });
	const model = pair ? 'gpt-6.2-sol' : 'fixture';
	const segment = segmentFixture();
	const candidateBindingHash = 'b'.repeat(64);
	const launchConfigHash = 'c'.repeat(64);
	const admission = {
		...member, registrationHash, operationId: pilotOperationId(member.runId, { scopeId, taskId: 'fixture-edit' }, 1),
		inputHash: governor.codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash),
		deadlineAtMs, estimatedMicrousd: 50,
	};
	const execution = { scopeId, admission, model, candidateBindingHash, launchConfigHash };
	const ownerInput = { governorRoot, stateRoot, delegatedRoot, artifactRoot, worktreeDir, execution };
	return { root, governor, ledger, segment, ownerInput, cleanup, options, governorPath, apiMember, reviewer, ceilingMicrousd };
}

test('real governor recovery fences a lost fixture, prevents relaunch, and retains unresolved spend', qualification, async (t) => {
	const { root, governor, ledger, segment, ownerInput, cleanup } = await setup(t);
	const { delegatedRoot, artifactRoot, worktreeDir, stateRoot, execution } = ownerInput;
	const { scopeId, admission } = execution;
	const owner = spawn(process.execPath, [ownerScript], {
		env: {}, cwd: root, stdio: ['pipe', 'ignore', 'inherit'],
	});
	const exited = once(owner, 'exit');
	let cgroup;
	cleanup.push(async () => {
		if (owner.pid !== undefined && owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
		await exited;
		if (cgroup && fs.existsSync(path.join(delegatedRoot, cgroup.identity.cgroupPath)) && !cgroup.isEmpty()) cgroup.terminate();
	});
	owner.stdin.end(JSON.stringify(ownerInput));
	const attempt = await until('acknowledged fixture edit', () => {
		const [row] = ledger.inspect(scopeId).attempts;
		if (row?.process && fs.existsSync(path.join(artifactRoot, row.launch.cgroupPath, 'fixture-ready'))) return row;
	});
	cgroup = governor.openPilotCgroup(delegatedRoot, attempt.launch);
	assert.equal(cgroup.isEmpty(), false);
	assert.equal(fs.readFileSync(path.join(worktreeDir, notePath), 'utf8'), 'updated\n');
	owner.kill('SIGKILL');
	assert.deepEqual(await exited, [null, 'SIGKILL']);

	const retry = () => governor.executePilotCodex({
		...execution, ledger, segment,
		prepare: () => assert.fail('Duplicate attempt reached launch preparation'), estimate: () => undefined,
	});
	const nextAdmission = { ...admission, operationId: 'next-attempt' };
	assert.deepEqual(await retry(), { status: 'existing', active: true, attemptId: attempt.attemptId });
	assert.throws(() => ledger.assess(scopeId, nextAdmission), { code: 'ERR_CONCURRENCY_LIMIT' });

	const recovery = {
		ledger, scopeId, attemptId: attempt.attemptId, delegatedRoot, artifactRoot, cleanupTimeoutMs: 1000,
		authorize: async (scope, id) => scope === scopeId && id === attempt.attemptId,
	};
	assert.equal(await governor.recoverPilotLaunch({ ...recovery, fenceBridge: async () => undefined }), 'held');
	await until('kernel-confirmed cgroup exit', () => cgroup.isEmpty());
	assert.equal(ledger.inspect(scopeId).accounting.heldMicrousd, 50n);
	assert.throws(() => ledger.assess(scopeId, nextAdmission), { code: 'ERR_CONCURRENCY_LIMIT' });

	const fencedRecovery = {
		...recovery,
		async fenceBridge(scope, id) {
			assert.equal(scope, scopeId);
			assert.equal(id, attempt.attemptId);
			const receipt = fencePilotFixtureLease(bridgeBinding(stateRoot, { scopeId: scope, attemptId: id }));
			assert.equal(receipt.candidateRevision, 1);
			assert.equal(receipt.candidateUncertain, false);
			return receipt.evidenceHash;
		},
	};
	assert.equal(await governor.recoverPilotLaunch(fencedRecovery), 'quiescent');
	cgroup = undefined;
	assert.equal(await governor.recoverPilotLaunch(fencedRecovery), 'quiescent');
	assert.deepEqual(await retry(), { status: 'existing', active: false, attemptId: attempt.attemptId });
	assert.deepEqual(ledger.assess(scopeId, nextAdmission), { status: 'available' });
	assert.throws(() => ledger.assess(scopeId, { ...nextAdmission, estimatedMicrousd: 51 }), {
		code: 'ERR_BUDGET_RESERVATION_DENIED',
	});
	const final = ledger.inspect(scopeId);
	assert.equal(final.attempts.length, 1);
	assert.equal(final.accounting.heldMicrousd, 50n);
	assert.equal(final.accounting.estimatedMicrousd, 0n);
	assert.equal(fs.existsSync(path.join(delegatedRoot, attempt.launch.cgroupPath)), false);
});

const fixtures = {
	missing: undefined,
	partial: `
		test('content matches @ac AC-01 @case AC-01.1', () => assert.equal(note.trim(), 'updated'));
	`,
	verified: `
		test('content matches @ac AC-01 @case AC-01.1', () => assert.equal(note.trim(), 'updated'));
		test('newline is preserved @ac AC-01 @case AC-01.2', () => assert.ok(note.endsWith('\\n')));
	`,
};

function writeTests(worktreeDir, fixture) {
	fs.writeFileSync(path.join(worktreeDir, testPath), `
		import assert from 'node:assert/strict';
		import fs from 'node:fs';
		import { test } from 'node:test';
		const note = fs.readFileSync(new URL('./note.txt', import.meta.url), 'utf8');
		${fixture}
	`);
}

function completeCodex(root, ownerInput) {
	return new Promise((resolve, reject) => {
		const child = execFile(process.execPath, [ownerScript], { cwd: root, env: {}, timeout: 15_000 }, (error, stdout) => {
			if (error) return reject(error);
			try {
				resolve(JSON.parse(stdout));
			} catch (parseError) {
				reject(parseError);
			}
		});
		child.stdin.end(JSON.stringify({ ...ownerInput, complete: true }));
	});
}

for (const [mode, fixture] of Object.entries(fixtures)) {
	test(`governed completion is only a proposal: ${mode} acceptance evidence`, qualification, async (t) => {
		const { root, ownerInput, ledger } = await setup(t);
		const { worktreeDir, execution } = ownerInput;
		if (fixture) writeTests(worktreeDir, fixture);
		const { proposal, validation } = await completeCodex(root, ownerInput);
		assert.deepEqual(proposal, { summary: 'Every obligated test passes.' });
		assert.equal(fs.readFileSync(path.join(worktreeDir, notePath), 'utf8'), 'updated\n');
		assert.match(ledger.inspect(execution.scopeId).attempts[0].quiescenceHash, /^[a-f0-9]{64}$/);
		if (mode === 'missing') {
			assert.equal(validation.status, 'rejected');
			assert.equal(validation.reason, 'missing-authored-files');
			assert.match(validation.detail, /src\/note\.test\.mjs/);
		} else if (mode === 'partial') {
			assert.equal(validation.status, 'rejected');
			assert.equal(validation.reason, 'evidence-failed');
			assert.match(validation.detail, /AC-01\.2/);
		} else {
			assert.equal(validation.status, 'verified');
			assert.equal(validation.candidateRevision, 1);
			assert.match(validation.candidateDigest, /^[a-f0-9]{64}$/);
		}
	});
}

test('serial fake API and Codex arms share one budget, candidate checks and independent QA', qualification, async (t) => {
	const { root, ownerInput, ledger, segment, options, governorPath, apiMember, reviewer, ceilingMicrousd, cleanup } = await setup(t, true);
	const { worktreeDir, execution } = ownerInput;
	const { scopeId, admission } = execution;
	const apiWorktree = path.join(root, 'api-checkout');
	fs.mkdirSync(path.join(apiWorktree, 'src'), { recursive: true });
	fs.writeFileSync(path.join(apiWorktree, notePath), 'original\n');
	for (const dir of [apiWorktree, worktreeDir]) writeTests(dir, fixtures.verified);
	const apiLease = { leaseFile: path.join(root, 'api-lease.sqlite'), attemptId: 'serial-api-fixture' };
	const bridge = await startPilotFixtureBridge({
		worktreeDir: apiWorktree, lease: apiLease, allowedPathPrefixes: ['src'], readablePaths: [notePath],
		authoredPaths: [notePath], maxToolCalls: 2,
	});
	cleanup.push(() => bridge.close());
	const tool = async (name, args) => {
		const response = await fetch(bridge.url, {
			method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
			signal: AbortSignal.timeout(2000),
		});
		assert.equal(response.status, 200);
		const { result } = await response.json();
		assert.notEqual(result.isError, true);
		return JSON.parse(result.content[0].text);
	};
	const port = new RepositoryModelGovernor({
		governorPath, executeOptions: options,
		pilotApi: { scopeId, registrationHash: admission.registrationHash, routes: [apiMember, reviewer] },
	});
	const request = (member, operationId, prompt, schema, excludedVendors = []) => ({
		schemaVersion: '1.0.0', operationId, runId: member.runId, consumer: 'agent-sdlc', profile: member.profile,
		attribution: { phase: member.phase, taskId: 'fixture-edit', nodeId: member.phase, generation: 1, nodeAttempt: 1 },
		prompt, structuredOutputSchema: schema,
		routingConstraints: { requiredCapabilities: ['structured-output'], excludedVendors },
		requestedLimits: { maxCompletionTokens: 32 },
	});
	const calls = [];
	const output = { summary: 'Updated the fixture note.' };
	const usage = { promptTokens: 12, completionTokens: 2, source: 'provider' };
	options.adapters.set(apiMember.routeId, {
		routeId: apiMember.routeId,
		async execute({ prompt }) {
			assert.equal(prompt, segment.prompt);
			assert.throws(() => ledger.assess(scopeId, admission), { code: 'ERR_CONCURRENCY_LIMIT' });
			calls.push('api');
			return { status: 'succeeded', output: { ...output, replacement: 'updated\n' }, usage };
		},
	});
	const implementationSchema = {
		...segment.structuredOutputSchema,
		properties: { ...segment.structuredOutputSchema.properties, replacement: { type: 'string' } },
		required: ['summary', 'replacement'],
	};
	const api = await port.execute(request(apiMember, 'serial-api', segment.prompt, implementationSchema));
	assert.equal(api.route.model, execution.model);
	const before = await tool('read_file', { path: notePath });
	assert.equal(before.content, 'original\n');
	const edit = await tool('propose_edit', {
		path: notePath, candidateRevision: before.candidateRevision, expectedFileHash: before.hash,
		change: { kind: 'replace', content: api.output.replacement },
	});
	assert.equal(edit.candidateRevision, 1);
	const apiValidation = verifyPilotFixtureCompletion({
		proposal: { summary: api.output.summary }, fence: bridge.revokeAndDrain(), attemptId: apiLease.attemptId,
		task: {
			worktreeDir: apiWorktree, runId: apiMember.runId, taskId: 'fixture-edit', authoredPaths: [notePath],
			authoredTestPaths: [testPath], allowedPathPrefixes: ['src'], acceptanceCriteria,
			acceptanceEvidenceCommand: [process.execPath, '--test', '--test-reporter=tap', testPath],
		},
		execCli: (cmd, argv, spawnOptions) => execFileSync(cmd, argv, { ...spawnOptions, env: {} }),
	});
	assert.equal(apiValidation.status, 'verified');
	const qaSchema = { type: 'object', additionalProperties: false, properties: { pass: { type: 'boolean' } }, required: ['pass'] };
	const candidatePrompt = `Review fixture candidate digest ${apiValidation.candidateDigest}`;
	options.adapters.set(reviewer.routeId, {
		routeId: reviewer.routeId,
		async execute({ prompt }) {
			assert.equal(prompt, candidatePrompt);
			calls.push('qa');
			return { status: 'succeeded', output: { pass: true }, usage };
		},
	});
	const review = async (runId, authorVendor) => {
		const qa = await port.execute(request({ ...reviewer, runId }, `serial-qa-${runId}`, candidatePrompt, qaSchema, [authorVendor]));
		assert.equal(qa.route.canonicalVendor, 'xai');
		assert.equal(qa.output.pass, true);
	};
	await review(apiMember.runId, api.route.canonicalVendor);
	const first = ledger.inspect(scopeId);
	assert.equal(first.attempts.length, 2);
	assert.ok(first.accounting.estimatedMicrousd > 0n);
	const codex = await completeCodex(root, { ...ownerInput, priceUsage: true });
	assert.deepEqual(codex.validation, apiValidation);
	const afterCodex = ledger.inspect(scopeId);
	assert.equal(afterCodex.attempts.at(-1).request.mode, 'cli-segment');
	assert.equal(afterCodex.accounting.estimatedMicrousd - first.accounting.estimatedMicrousd, 15n);
	await review(admission.runId, codex.author.canonicalVendor);
	const final = ledger.inspect(scopeId);
	assert.deepEqual(calls, ['api', 'qa', 'qa']);
	assert.deepEqual(final.attempts.map(row => row.request.operationId), [
		'serial-api', `serial-qa-${apiMember.runId}`, admission.operationId, `serial-qa-${admission.runId}`,
	]);
	assert.equal(final.accounting.heldMicrousd, 0n);
	assert.throws(() => ledger.assess(scopeId, {
		...admission, operationId: 'new-segment', estimatedMicrousd: ceilingMicrousd,
	}), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
});
