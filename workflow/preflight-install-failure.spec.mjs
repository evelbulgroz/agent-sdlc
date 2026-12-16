import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { canonicalJson, sha256 } from '../policy/contracts.ts';
import { makeFixture, createMockExecCli } from '../testing/test-support.mjs';
import { getHydrationMarkerPath } from './hydration.ts';
import { executePreflightForSnapshot } from './preflight-gate.ts';
import { initializeCandidateFixture } from '../testing/candidate-verification-fixture.ts';

function fixture(t, outputs, installError = null) {
	const f = makeFixture('preflight-install');
	const worktree = path.join(f.runtimeDir, 'worktree');
	const { baseCommitSha, targetTreeSha } = initializeCandidateFixture(worktree);
	const marker = getHydrationMarkerPath(worktree);
	t.after(() => { fs.rmSync(marker, { force: true }); f.close(); });
	const initial = f.runtime.initialize({ runId: f.runId, goal: 'Check install retry' });
	const snapshot = {
		...initial, state: 'VERIFYING_PREFLIGHT', approvedSpecHash: 'a'.repeat(64),
		targetTreeSha, worktreePath: worktree, integrationWorktreePath: worktree,
		draftArtifact: f.artifacts.writeJson('draft', { goal: 'Ready', acceptanceCriteria: ['AC-01: Ready'] }),
	};
	f.store.saveAuthorization(createDefaultAuthorizationEnvelope({
		runId: f.runId, approvedSpecHash: snapshot.approvedSpecHash, baseCommitSha,
		allowedPackages: ['services/billing'], allowedPathPrefixes: ['services/billing'],
	}));
	f.store.database.prepare('UPDATE runs SET state=?,state_json=?,state_hash=? WHERE run_id=?')
		.run(snapshot.state, canonicalJson(snapshot), sha256(snapshot), f.runId);
	fs.writeFileSync(marker, '{}');
	fs.writeFileSync(path.join(worktree, '.hydration-fingerprint.json'), 'old');
	let verifies = 0, installs = 0;
	const events = [];
	const pass = createMockExecCli({ preflightStatus: 'OK', baseCommitSha });
	f.runtime.execCli = (command, args, options) => {
		if (command === 'pnpm' && args[0] === 'install') {
			installs++;
			events.push('install');
			assert.equal(fs.existsSync(marker), false);
			assert.equal(fs.existsSync(path.join(worktree, '.hydration-fingerprint.json')), false);
			if (installError) throw installError;
			fs.mkdirSync(path.join(worktree, 'node_modules'), { recursive: true });
			return '';
		}
		if (command === 'pnpm' && args.includes('agent:verify')) {
			events.push('verify');
			const output = outputs[verifies++];
			if (output === 'OK') return pass(command, args, options);
			throw Object.assign(new Error('verifier failed'), { status: 1, stdout: output, stderr: '' });
		}
		return '';
	};
	return { ...f, runtimeDir: worktree, snapshot, events, counts: () => ({ verifies, installs }) };
}

const FINISHED_TEST_SCRIPT = 'Test failed. See above for more details.';
const MISSING_INSTALL = 'node_modules missing';

function recordedPreflightStatus(snapshot, artifacts) {
	if (!snapshot.preflightBindingArtifact) return null;
	return artifacts.readJson(snapshot.preflightBindingArtifact).status ?? null;
}

test('@ac AC-02 @case AC-02.1 missing node_modules reinstalls once and reruns preflight', async t => {
	const f = fixture(t, ['node_modules missing', 'OK']);
	const result = await executePreflightForSnapshot(f.runtime, f.snapshot);
	assert.deepEqual(f.counts(), { verifies: 2, installs: 1 });
	assert.deepEqual(f.events, ['verify', 'install', 'verify']);
	assert.ok(!['VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE', 'HYDRATION_FAILED'].includes(result.snapshot.blockedReason));
});

test('@ac AC-02 @case AC-02.2 repeated missing node_modules blocks as hydration failure', async t => {
	const f = fixture(t, ['node_modules missing', 'node_modules missing']);
	const { snapshot } = await executePreflightForSnapshot(f.runtime, f.snapshot);
	assert.deepEqual(f.counts(), { verifies: 2, installs: 1 });
	assert.equal(snapshot.state, 'ESCALATED');
	assert.equal(snapshot.blockedReason, 'HYDRATION_FAILED');
	assert.equal(snapshot.lastError.code, 'HYDRATION_FAILED');
	assert.equal(snapshot.lastError.message.includes('busy port'), false);
});

test('@ac AC-02 @case AC-02.3 EADDRINUSE does not reinstall', async t => {
	const f = fixture(t, ['Error: listen EADDRINUSE: address already in use :::3000']);
	const { snapshot } = await executePreflightForSnapshot(f.runtime, f.snapshot);
	assert.deepEqual(f.counts(), { verifies: 1, installs: 0 });
	assert.equal(snapshot.blockedReason, 'VERIFICATION_OUTSIDE_AUTHORIZED_SCOPE');
	assert.equal(fs.existsSync(getHydrationMarkerPath(f.runtimeDir)), true);
});

test('@ac AC-03 @case AC-03.1 authorized collection failure stays repairable', async t => {
	const f = fixture(t, ['FAIL: vitest collection-failed services/billing/src/check.spec.ts']);
	const { snapshot } = await executePreflightForSnapshot(f.runtime, f.snapshot);
	assert.equal(snapshot.state, 'ESCALATED');
	assert.equal(snapshot.blockedReason, 'AUTONOMOUS_REPAIR_RETIRED');
	assert.equal(snapshot.lastError.message.includes('busy port'), false);
	const blocked = f.store.listEvents(f.runId).filter(event => event.eventType === 'RUN_BLOCKED').at(-1);
	assert.equal(blocked.payload.failurePacket.classification, 'test_failure');
	assert.deepEqual(f.counts(), { verifies: 1, installs: 0 });
});

test('failed install preserves HYDRATION_FAILED without a second verifier call', async t => {
	const f = fixture(t, ['node_modules missing'], new Error('offline install'));
	await assert.rejects(executePreflightForSnapshot(f.runtime, f.snapshot), error =>
		error.code === 'HYDRATION_FAILED' && error.message.includes('offline install') && !error.message.includes('busy port'));
	assert.deepEqual(f.counts(), { verifies: 1, installs: 1 });
});

test('@ac AC-02 @case AC-02.1 missing install output mixed with coverage or port errors still retries once', async t => {
	for (const mixed of ['node_modules missing\ncoverage: FAIL\ncollection-failed',
		'node_modules missing\nError: listen EADDRINUSE: address already in use :::3000',
		`node_modules missing\n${'.'.repeat(70000)}\ncoverage: FAIL\ncollection-failed`]) {
		const f = fixture(t, [mixed, 'OK']);
		const { snapshot } = await executePreflightForSnapshot(f.runtime, f.snapshot);
		assert.deepEqual(f.counts(), { verifies: 2, installs: 1 });
		assert.deepEqual(f.events, ['verify', 'install', 'verify']);
		assert.ok(snapshot.preflightBindingArtifact);
	}
});

test('@ac AC-01 @case AC-01.1 a finished test script that warns about node_modules does not reinstall', async t => {
	const mixed = `${FINISHED_TEST_SCRIPT}\n${MISSING_INSTALL}`;
	const plain = mixed.replace(MISSING_INSTALL, '');
	const warned = fixture(t, [mixed]);
	const unmarked = fixture(t, [plain]);
	const warnedResult = await executePreflightForSnapshot(warned.runtime, warned.snapshot);
	const plainResult = await executePreflightForSnapshot(unmarked.runtime, unmarked.snapshot);
	for (const run of [warned, unmarked]) {
		assert.deepEqual(run.counts(), { verifies: 1, installs: 0 });
		assert.equal(fs.existsSync(getHydrationMarkerPath(run.runtimeDir)), true);
	}
	assert.equal(warnedResult.snapshot.blockedReason, plainResult.snapshot.blockedReason);
	assert.notEqual(warnedResult.snapshot.blockedReason, 'HYDRATION_FAILED');
	assert.notEqual(recordedPreflightStatus(warnedResult.snapshot, warned.artifacts), 'OK');
	assert.notEqual(recordedPreflightStatus(plainResult.snapshot, unmarked.artifacts), 'OK');
});

test('@ac AC-01 @case AC-01.2 a finished test on the second result keeps the ordinary failure', async t => {
	const second = `${FINISHED_TEST_SCRIPT}\n${MISSING_INSTALL}`;
	const plainSecond = second.replace(MISSING_INSTALL, '');
	const mixed = fixture(t, [MISSING_INSTALL, second]);
	const plain = fixture(t, [MISSING_INSTALL, plainSecond]);
	const mixedResult = await executePreflightForSnapshot(mixed.runtime, mixed.snapshot);
	const plainResult = await executePreflightForSnapshot(plain.runtime, plain.snapshot);
	for (const run of [mixed, plain]) {
		assert.deepEqual(run.counts(), { verifies: 2, installs: 1 });
		assert.equal(fs.existsSync(getHydrationMarkerPath(run.runtimeDir)), true);
	}
	assert.equal(mixedResult.snapshot.blockedReason, plainResult.snapshot.blockedReason);
	assert.equal(mixedResult.snapshot.lastError.code, plainResult.snapshot.lastError.code);
	assert.notEqual(mixedResult.snapshot.blockedReason, 'HYDRATION_FAILED');
	assert.notEqual(recordedPreflightStatus(mixedResult.snapshot, mixed.artifacts), 'OK');
	assert.notEqual(recordedPreflightStatus(plainResult.snapshot, plain.artifacts), 'OK');
});

test('@ac AC-02 @case AC-02.2 mixed missing install output on the second verification blocks as hydration failure', async t => {
	for (const mixed of ['node_modules missing\ncoverage: FAIL\ncollection-failed',
		'node_modules missing\nError: listen EADDRINUSE: address already in use :::3000']) {
		const f = fixture(t, ['node_modules missing', mixed]);
		const { snapshot } = await executePreflightForSnapshot(f.runtime, f.snapshot);
		assert.deepEqual(f.counts(), { verifies: 2, installs: 1 });
		assert.equal(snapshot.state, 'ESCALATED');
		assert.equal(snapshot.blockedReason, 'HYDRATION_FAILED');
		assert.equal(snapshot.lastError.code, 'HYDRATION_FAILED');
	}
});
