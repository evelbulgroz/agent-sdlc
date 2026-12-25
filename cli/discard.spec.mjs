import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from './cli.ts';
import { sweepRuns } from '../persistence/run-archive.ts';
import { acquireRunMutation } from '../persistence/run-mutation-lock.ts';
import { archiveRoot, liveRunRoot } from '../persistence/run-paths.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { withSegmentFixture } from '../testing/governor-segment-fixture.mjs';
import { SILENT_STREAMS } from '../testing/shell-driver-support.ts';

const runId = '2026-01-01-discard';
const time = '2026-01-01T00:00:00.000Z';
const now = '2026-01-09T00:00:00.000Z';

function setup(t, state = 'FAILED') {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-discard-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const runDir = path.join(liveRunRoot(rootDir), runId);
	fs.mkdirSync(runDir, { recursive: true });
	const store = new RuntimeStore(path.join(runDir, 'runtime.sqlite'));
	store.database.prepare(`INSERT INTO runs (run_id, thread_id, runtime_revision, projection_revision, state,
		state_hash, state_json, semantic_repairs_count, created_at, updated_at)
		VALUES (?, 'thread', 1, 1, ?, 'test', ?, 0, ?, ?)`)
		.run(runId, state, JSON.stringify({ runId, state }), time, time);
	store.close();
	const git = (...args) => execFileSync('git', args, { cwd: rootDir, stdio: 'pipe', encoding: 'utf8' });
	git('init', '-b', 'main');
	git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-m', 'fixture');
	const call = (argv, options) => runCli([...argv, '--run', runId], { rootDir, streams: SILENT_STREAMS, ...options });
	return { rootDir, runDir, git, call };
}

function ledgerFor(rootDir, { closed, stateRoot = path.join(rootDir, 'tools/.model-usage') }) {
	const ledger = withSegmentFixture({
		runId, policyVersion: '1.1.0', pricingVersion: '1.0.0', createdAt: time,
		runDeadlineAt: '2026-01-01T01:00:00Z', attempts: [], operations: {}, reservations: [],
	}, { segment: { closed, dispatched: true, hold: true, usage: { kind: 'missing' } } });
	const file = path.join(stateRoot, 'runs', `${runId}.json`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(ledger));
	return file;
}

test('discards an unclaimed stopped run, fences stale retries, and archives the receipt without moving a hold', async t => {
	const { rootDir, runDir, call, git } = setup(t, 'READY_FOR_GIT_APPROVAL');
	const target = path.join(runDir, 'worktree');
	git('worktree', 'add', '--detach', target, 'HEAD');
	const ledger = ledgerFor(rootDir, { closed: true });
	const original = fs.readFileSync(ledger, 'utf8');
	assert.equal((await call(['shell', 'discard'])).result.error.code, 'INVALID_INPUT');
	for (const claim of ['execution', 'cancellation']) {
		const release = acquireRunMutation(rootDir, runId, claim);
		try {
			assert.equal((await call(['shell', 'discard', '--confirm'])).result.error.code, 'STORE_BUSY');
		} finally {
			release();
		}
	}
	const first = await call(['shell', 'discard', '--confirm'], {
		gitCli(command, args, options) {
			if (args[0] === 'worktree' && args[1] === 'remove') throw new Error('injected removal failure');
			return execFileSync(command, args, options);
		},
	});
	assert.deepEqual(first.result.discard.pending, ['worktree']);
	assert.equal(first.exitCode, 3);
	assert.equal((await call(['resume', '--retry'])).result.error.code, 'OPERATION_NOT_PERMITTED');
	assert.deepEqual(sweepRuns({ rootDir, now }).skipped, [runId]);
	const complete = await call(['shell', 'discard', '--confirm']);
	assert.equal(complete.exitCode, 0);
	assert.deepEqual(complete.result.discard.pending, []);
	assert.equal(fs.existsSync(target), false);
	assert.deepEqual((await call(['shell', 'watch'])).result.discard, complete.result.discard);
	assert.deepEqual(sweepRuns({ rootDir, now }).archived, [runId]);
	assert.equal(fs.readFileSync(ledger, 'utf8'), original);
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archiveRoot(rootDir), runId, 'discard.json'), 'utf8')), complete.result.discard);
	assert.deepEqual((await call(['shell', 'discard', '--confirm'])).result.discard, complete.result.discard);
});

test('half-archive finalization keeps a newer live runtime revision', t => {
	const { rootDir, runDir } = setup(t);
	sweepRuns({ rootDir, now, afterRenameBeforeCleanup() { throw new Error('interrupted archive'); } });
	const store = new RuntimeStore(path.join(runDir, 'runtime.sqlite'));
	try {
		store.database.prepare(`UPDATE runs SET runtime_revision = 2 WHERE run_id = ?`).run(runId);
	} finally {
		store.close();
	}
	assert.equal(sweepRuns({ rootDir, now }).deferred[runId], 'archive-finalization-pending');
	assert.equal(fs.existsSync(path.join(runDir, 'runtime.sqlite')), true);
});

test('a stopped run with an active API reservation cannot be discarded or pruned', async t => {
	const { rootDir, runDir, call } = setup(t, 'CANCELLED');
	const route = { routeId: 'api', provider: 'openai', model: 'gpt-5', canonicalVendor: 'openai' };
	const owner = { ownerPid: process.pid, ownerToken: 'test', consumer: 'agent-sdlc', profile: 'implementer' };
	const deadline = '2026-01-01T01:00:00.000Z';
	const file = path.join(rootDir, 'tools/.model-usage/runs', `${runId}.json`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({
		schemaVersion: '1.2.0', runId, policyVersion: '1.1.0', pricingVersion: '1.0.0', createdAt: time,
		runDeadlineAt: deadline, attempts: [],
		operations: { op: { ...owner, route, state: 'active', inputHash: 'a'.repeat(64), attribution: {},
			firstReservedAt: time, operationDeadlineAt: deadline, usageRecordIds: [] } },
		reservations: [{ ...owner, ...route, id: 'reservation', attemptId: 'attempt', operationId: 'op',
			routeClass: 'standard', reservedAt: time, deadlineAt: deadline, retryIndex: 0, failoverIndex: 0,
			charge: { totalTokens: 10, promptTokens: 10, completionTokens: 0, physicalCalls: 1, costMicrousd: 5, premiumRequestUnits: 1 },
			runLimitSnapshot: { maxTotalTokens: 100, maxPhysicalCalls: 5, maxCostMicrousd: 10, maxPremiumRequestUnits: 5 },
			estimator: { name: 'char-div-4', version: '1.0.0' } }],
	}));
	assert.equal((await call(['shell', 'discard', '--confirm'])).result.error.metadata.reason, 'active-governor-reservation');
	assert.equal(sweepRuns({ rootDir, now }).deferred[runId], 'active-governor-reservation');
	assert.equal(fs.existsSync(path.join(runDir, 'runtime.sqlite')), true);
});

test('prune, half-archive finalization and discard retain an unclosed or unreadable configured-root ledger', async t => {
	const { rootDir, runDir, call } = setup(t);
	const stateRoot = path.join(rootDir, 'custom-usage');
	const previous = process.env.MODEL_USAGE_STATE_DIR;
	process.env.MODEL_USAGE_STATE_DIR = stateRoot;
	t.after(() => {
		if (previous === undefined) delete process.env.MODEL_USAGE_STATE_DIR;
		else process.env.MODEL_USAGE_STATE_DIR = previous;
	});
	ledgerFor(rootDir, { closed: true, stateRoot });
	sweepRuns({ rootDir, now, afterRenameBeforeCleanup() { throw new Error('interrupted archive'); } });
	assert.equal(fs.existsSync(path.join(archiveRoot(rootDir), runId)), true);
	const ledger = ledgerFor(rootDir, { closed: false, stateRoot });
	assert.equal(sweepRuns({ rootDir, now, dryRun: true }).deferred[runId], 'unclosed-segment');
	assert.deepEqual(sweepRuns({ rootDir, now }).skipped, [runId]);
	assert.equal((await call(['shell', 'discard', '--confirm'])).result.error.metadata.reason, 'unclosed-segment');
	fs.writeFileSync(ledger, '{malformed');
	assert.deepEqual(sweepRuns({ rootDir, now }).skipped, [runId]);
	assert.equal(fs.existsSync(runDir), true);
	ledgerFor(rootDir, { closed: true, stateRoot });
	sweepRuns({ rootDir, now });
	assert.equal(fs.existsSync(runDir), false);
	assert.equal(fs.existsSync(ledger), true);
});

test('discards each authorized stopped state and refuses live, delivered, or ambiguous worktree ownership', async t => {
	for (const state of ['BLOCKED', 'ESCALATED', 'BUDGET_EXHAUSTED', 'CANCELLED', 'EXECUTING_IMPLEMENTATION', 'DONE']) {
		const { call } = setup(t, state);
		const result = await call(['shell', 'discard', '--confirm']);
		assert.equal(Boolean(result.result.discard?.completedAt), !['EXECUTING_IMPLEMENTATION', 'DONE'].includes(state), state);
	}
	const { call, runDir } = setup(t);
	const foreign = path.join(runDir, 'worktree');
	fs.mkdirSync(foreign);
	fs.writeFileSync(path.join(foreign, 'unknown.txt'), 'preserve');
	assert.equal((await call(['shell', 'discard', '--confirm'])).result.error.code, 'WORKTREE_FAILED');
	assert.equal(fs.readFileSync(path.join(foreign, 'unknown.txt'), 'utf8'), 'preserve');
});
