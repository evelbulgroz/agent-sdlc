import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { captureTaskDelta } from '../execution/task-tree-delta.ts';
import { sha256 } from '../policy/contracts.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { qualityParentRevisionHash } from './quality-checkpoints.ts';
import { preflightQualityRepairBasis } from './preflight-quality-repair-basis.ts';

function selectTask(f, taskId, { parentRevisionSetHash, parentTreeSha = f.tree,
	targetTreeSha = f.tree, patchHash = crypto.createHash('sha256').digest('hex'),
	command = f.plan.tasks.find(task => task.taskId === taskId).verificationCommand } = {}) {
	const q = f.store.quality;
	const artifactHash = f.artifacts.writeJson('fixture-task-verification', { taskId, exitCode: 0 });
	const receiptHash = q.saveVerificationReceipt({ schemaVersion: '1.0.0', runId: f.runId,
		taskId, executionRevision: 0, treeSha: targetTreeSha, command,
		artifactHash, exitCode: 0, status: 'passed' });
	q.saveTaskRevision({ schemaVersion: '1.0.0', runId: f.runId, taskPlanHash: f.snapshot.taskPlanHash,
		taskId, executionRevision: 0, correctionId: null, parentTreeSha, targetTreeSha, patchHash,
		parentRevisionSetHash: parentRevisionSetHash ?? qualityParentRevisionHash(
			f.plan, taskId, q.listCurrentTaskRevisions(f.runId)),
		status: 'completed', receiptHashes: [receiptHash] });
	q.selectTaskRevision(f.runId, taskId, 0);
}

test('checkpoint repair basis binds selected revisions and dependent tasks to the failed tree', t => {
	const f = taskQualityFixture(t, { withConsumer: true });
	fs.writeFileSync(path.join(f.worktreeDir, 'src/a.ts'), 'export const value = 2;\n');
	const delta = captureTaskDelta({ task: f.candidate, worktreeDir: f.worktreeDir, rootDir: f.rootDir,
		gitCli: execFileSync, rawPatchHash: true });
	assert.notEqual(delta.targetTreeSha, f.tree);
	const snapshot = { ...f.snapshot, targetTreeSha: delta.targetTreeSha };
	const input = { runtime: f.runtime, snapshot, ownerTaskId: 'vertical-task' };
	assert.throws(() => preflightQualityRepairBasis(input), /all current task selections/);
	selectTask(f, 'enable-task', { targetTreeSha: delta.targetTreeSha, patchHash: delta.patchHash });
	for (const taskId of ['vertical-task', 'consumer-task']) {
		selectTask(f, taskId, { parentTreeSha: delta.targetTreeSha, targetTreeSha: delta.targetTreeSha });
	}
	const basis = preflightQualityRepairBasis(input);
	assert.deepEqual(basis.affectedTaskIds, ['vertical-task', 'consumer-task']);
	assert.deepEqual(basis.expectedRevisions.map(item => [item.taskId, item.executionRevision]), [
		['enable-task', 0], ['vertical-task', 0], ['consumer-task', 0],
	]);
	assert.equal(basis.candidateTreeSha, delta.targetTreeSha);
	assert.equal(basis.taskPlanHash, snapshot.taskPlanHash);
	assert.equal(basis.authorizationHash, sha256(f.auth));
	assert.equal(basis.budgetLedgerHash, f.store.quality.budgetHash(f.runId));
	assert.throws(() => preflightQualityRepairBasis({ ...input, ownerTaskId: 'missing' }), /Unknown correction owner/);
	assert.throws(() => preflightQualityRepairBasis({ ...input,
		snapshot: { ...snapshot, targetTreeSha: f.tree } }), /do not recreate/);
	assert.throws(() => preflightQualityRepairBasis({ ...input,
		snapshot: { ...snapshot, taskPlanHash: '0'.repeat(64) } }), /hash|frozen/i);
	const receiptHash = f.store.quality.getCurrentTaskRevision(f.runId, 'vertical-task').receiptHashes[0];
	f.store.database.prepare('INSERT INTO quality_invalidations VALUES (?,?,?,?)')
		.run(f.runId, 'verification-receipt', receiptHash, 'fixture-invalidation');
	assert.throws(() => preflightQualityRepairBasis(input), /current receipts/);
});

test('checkpoint repair basis rejects stale parent provenance before staging', t => {
	const f = taskQualityFixture(t);
	selectTask(f, 'enable-task');
	selectTask(f, 'vertical-task', { parentRevisionSetHash: '0'.repeat(64) });
	assert.throws(() => preflightQualityRepairBasis({ runtime: f.runtime,
		snapshot: { ...f.snapshot, targetTreeSha: f.tree }, ownerTaskId: 'vertical-task' }),
	/parent revision binding changed/);
	assert.equal(f.store.quality.listRevisionSelections(f.runId).every(selection => selection.eligible), true);
});

test('checkpoint repair basis rejects verification for a different task command', t => {
	const f = taskQualityFixture(t);
	selectTask(f, 'enable-task', { command: ['node', 'different.mjs'] });
	selectTask(f, 'vertical-task');
	assert.throws(() => preflightQualityRepairBasis({ runtime: f.runtime,
		snapshot: { ...f.snapshot, targetTreeSha: f.tree }, ownerTaskId: 'vertical-task' }),
	/current receipts/);
});
