import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { taskSegmentLeaseDigest } from '@evelbulgroz/model-usage-govenor';
import { runQuiescenceReason } from './run-quiescence.ts';
import { runLifecycleDirectory } from './run-mutation-lock.ts';
import {
	persistNewTaskSegmentLease, readTaskSegmentLease, revokeAndDrainTaskSegment, underTaskSegmentCheck, underTaskSegmentWriter,
} from './task-segment-lease.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-bridge-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const lease = { schemaVersion: '1.0.0', leaseId: 'lease', runId: '2026-12-24-bridge-test', taskId: 'task',
		operationId: 'segment:one', attemptId: 'attempt', recoveryLocator: 'opaque',
		initialRevision: 'a'.repeat(64), endpointIdentity: 'b'.repeat(64) };
	return { root, lease };
}

test('revocation fences new actions before drain, and a held writer prevents acknowledgement', t => {
	const { root, lease } = fixture(t);
	const read = () => readTaskSegmentLease(root, lease.runId);
	const forbidden = { code: 'OPERATION_NOT_PERMITTED' };
	const run = (owner, action) => underTaskSegmentWriter(root, lease.runId, owner, action);
	const drain = verify => revokeAndDrainTaskSegment(root, lease, verify);
	assert.equal(read(), null);
	assert.throws(() => persistNewTaskSegmentLease(root, { ...lease, token: 'not permitted' }, () => {}));
	assert.equal(read(), null);
	persistNewTaskSegmentLease(root, lease, () => {});
	assert.throws(() => persistNewTaskSegmentLease(root, lease, () => {}), forbidden);
	assert.throws(() => run(undefined, () => assert.fail()), forbidden);
	assert.throws(() => run({ ...lease, recoveryLocator: 'other' }, () => assert.fail()), forbidden);
	run(lease, () => {
		assert.throws(() => drain(() => assert.fail('active writer cannot be drained')), { code: 'STORE_BUSY' });
		assert.equal(read().status, 'revoked');
	});

	assert.throws(() => run(lease, () => assert.fail()), forbidden);
	assert.throws(() => drain(() => { throw new Error('candidate store unavailable'); }), /candidate store unavailable/);
	assert.equal(read().status, 'revoked');
	assert.throws(() => drain(() => ({ sequence: 0, revision: 'c'.repeat(64) })), forbidden);
	const acknowledgement = drain(() => ({ sequence: 2, revision: 'c'.repeat(64) }));
	assert.deepEqual(acknowledgement, {
		schemaVersion: '1.0.0', leaseDigest: taskSegmentLeaseDigest(lease), fenceSequence: 3,
		finalRevision: 'c'.repeat(64), disposition: 'drained',
	});
	assert.deepEqual(drain(() => assert.fail('durable receipt must be replayed')), acknowledgement);
	assert.deepEqual(read().acknowledgement, acknowledgement);
	assert.throws(() => persistNewTaskSegmentLease(root, { ...lease, leaseId: 'another' }, () => {}), forbidden);
	const next = { ...lease, leaseId: 'next', taskId: 'next-task', attemptId: 'next-attempt', operationId: 'segment:two' };
	persistNewTaskSegmentLease(root, next, () => {});
	assert.equal(read().lease.taskId, 'next-task');
	assert.equal(read().status, 'open');
});

test('revocation withholds a running check result and cannot drain before the runner settles', async t => {
	const { root, lease } = fixture(t);
	persistNewTaskSegmentLease(root, lease, () => {});
	const work = Promise.withResolvers();
	const checking = underTaskSegmentCheck(root, lease, () => work.promise);
	const readFinal = () => ({ sequence: 0, revision: lease.initialRevision });
	assert.throws(() => revokeAndDrainTaskSegment(root, lease, readFinal), { code: 'STORE_BUSY' });
	assert.throws(() => underTaskSegmentWriter(root, lease.runId, lease, () => assert.fail()), { code: 'STORE_BUSY' });
	work.resolve('not disclosed');
	await assert.rejects(checking, { code: 'OPERATION_NOT_PERMITTED' });
	assert.equal(revokeAndDrainTaskSegment(root, lease, readFinal).fenceSequence, 1);
});

test('cleanup cannot infer process closure from local drain or ignore a corrupt lease', t => {
	const { root, lease } = fixture(t);
	const databasePath = path.join(root, 'runtime.sqlite');
	const db = new DatabaseSync(databasePath);
	db.exec('CREATE TABLE runs(run_id TEXT, state_json TEXT); CREATE TABLE events(run_id TEXT, event_type TEXT)');
	db.prepare('INSERT INTO runs VALUES (?, ?)').run(lease.runId, JSON.stringify({ runId: lease.runId }));
	db.close();
	const check = () => runQuiescenceReason(root, { runId: lease.runId, state: 'CANCELLED', stateDoc: {}, databasePath });
	assert.equal(check(), null);
	persistNewTaskSegmentLease(root, lease, () => {});
	assert.equal(check(), 'unclosed-segment');
	revokeAndDrainTaskSegment(root, lease, () => ({ sequence: 0, revision: lease.initialRevision }));
	assert.equal(check(), 'unclosed-segment');
	const file = path.join(runLifecycleDirectory(root), `${lease.runId}.bridge-lease.json`);
	assert.equal(fs.statSync(file).mode & 0o777, 0o600);
	fs.writeFileSync(file, '{}');
	assert.equal(check(), 'unverified-recovery-state');
});
