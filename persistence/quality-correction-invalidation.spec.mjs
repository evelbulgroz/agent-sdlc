import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../policy/contracts.ts';
import { H, T, TIME, binding, initialize, makeFixture } from '../testing/quality-test-support.ts';

test('correction invalidates affected revisions and evidence without touching independent receipts', () => {
	const fixture = makeFixture('quality-invalidation');
	try {
		initialize(fixture);
		const q = fixture.store.quality;
		const receiptHashes = new Map();
		for (const taskId of ['task-a', 'task-b']) {
			const artifactHash = fixture.artifacts.writeJson('verification', { taskId, exitCode: 0 });
			const receiptHash = q.saveVerificationReceipt({ schemaVersion: '1.0.0', runId: fixture.runId,
				taskId, executionRevision: 0, treeSha: T, command: ['node', 'test.mjs'],
				artifactHash, exitCode: 0, status: 'passed' });
			receiptHashes.set(taskId, receiptHash);
			q.saveTaskRevision({ schemaVersion: '1.0.0', runId: fixture.runId, taskPlanHash: H, taskId,
				executionRevision: 0, correctionId: null, parentTreeSha: T, targetTreeSha: T,
				patchHash: H, parentRevisionSetHash: H, status: 'completed', receiptHashes: [receiptHash] });
			q.selectTaskRevision(fixture.runId, taskId, 0);
		}
		const candidate = binding(fixture);
		q.registerWorktree({ runId: fixture.runId, registryId: 'registry-a', kind: 'slice', ownerId: 'slice-a',
			relativePath: 'worktrees/checkpoints/a', bindingHash: sha256(candidate), sourceHash: H });
		q.saveClosure({ schemaVersion: '1.0.0', binding: candidate,
			selectedRevisions: [{ taskId: 'task-a', executionRevision: 0, patchHash: H }],
			registryId: 'registry-a', status: 'accepted', receiptHashes: [receiptHashes.get('task-a')],
			reviewOperationIds: [] });
		fixture.store.createInterrupt({ interruptId: 'interrupt-a', runId: fixture.runId, kind: 'QUALITY_REVIEW',
			stateHash: H, requestArtifact: fixture.artifacts.writeJson('interrupt', {}), createdAt: TIME });
		q.bindInterrupt({ runId: fixture.runId, interruptId: 'interrupt-a', bindingHash: sha256(candidate),
			findingIds: ['finding-a'], expectedRevisions: [{ taskId: 'task-a', executionRevision: 0 }],
			affectedTaskIds: ['task-a'] });
		const input = { runId: fixture.runId, expectedBindingHash: sha256(candidate), affectedTaskIds: ['task-a'],
			correctionId: 'correction-a', answer: {
				schemaVersion: '1.0.0', answerId: 'answer-a', interruptId: 'interrupt-a',
				bindingHash: sha256(candidate), findingIds: ['finding-a'], action: 'approve-correction',
				rationale: 'Fix owner source', evidenceHashes: [], correction: {
					owners: [{ taskId: 'task-a', expectedRevision: 0, editPaths: ['src/a.ts'] }],
					rerunObligationIds: [], maxSourceEditIterations: 1, expectedBudgetLedgerHash: q.budgetHash(fixture.runId),
				},
			} };
		assert.throws(() => q.consumeAnswer({ ...input, expectedBindingHash: H }), /Stale/);
		assert.equal(q.listRevisionSelections(fixture.runId).every(entry => entry.eligible), true);
		assert.ok(q.getVerificationReceipt(fixture.runId, receiptHashes.get('task-a')));
		q.consumeAnswer(input);
		assert.deepEqual(q.listRevisionSelections(fixture.runId), [
			{ taskId: 'task-a', executionRevision: 0, eligible: false },
			{ taskId: 'task-b', executionRevision: 0, eligible: true },
		]);
		assert.equal(q.getVerificationReceipt(fixture.runId, receiptHashes.get('task-a')), null);
		assert.ok(q.getVerificationReceipt(fixture.runId, receiptHashes.get('task-b')));
		assert.equal(q.getClosure(fixture.runId, 'slice-a', 0).status, 'invalidated');
		assert.equal(q.getTaskRevision(fixture.runId, 'task-a', 0).status, 'completed');
		assert.deepEqual(q.consumeAnswer(input), { answerHash: sha256(input.answer), correctionId: 'correction-a' });
	} finally { fixture.close(); }
});
