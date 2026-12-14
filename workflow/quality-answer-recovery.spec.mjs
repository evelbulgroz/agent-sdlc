import assert from 'node:assert/strict';
import test from 'node:test';
import { computeContinuation } from '../cli/continuation.ts';
import { sha256 } from '../policy/contracts.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { createApplyQualityAnswerNode } from './nodes/quality-answer.ts';
import { blockQualityCheckpoint } from './quality-interrupt.ts';

const H = 'a'.repeat(64);

for (const action of ['confirm', 'refute']) {
test(`a consumed ${action} answer replays after a failed transition without requiring another answer`, async t => {
	const f = taskQualityFixture(t);
	const binding = { runId: f.runId, approvedSpecHash: H, taskPlanHash: f.snapshot.taskPlanHash,
		qualityPolicyHash: sha256(f.plan.qualityPolicy), checkpointId: 'vertical', checkpointKind: 'slice',
		ownerId: 'vertical', candidateRevision: 0, baseCommitSha: f.base, treeSha: f.tree,
		revisionSetHash: sha256([]), preparationHash: H };
	const bindingHash = sha256(binding);
	if (action === 'refute') {
		const receiptHash = f.store.quality.saveVerificationReceipt({
			schemaVersion: '1.0.0', runId: f.runId, taskId: 'enable-task', executionRevision: 0,
			treeSha: f.tree, command: ['pnpm', 'test'], exitCode: 0, status: 'passed',
			artifactHash: f.artifacts.writeJson('verification', { exitCode: 0 }),
		});
		f.store.quality.registerWorktree({
			runId: f.runId, registryId: 'vertical', kind: 'slice', ownerId: 'vertical',
			relativePath: 'worktrees/enable-task', bindingHash, sourceHash: H,
		});
		f.store.quality.saveClosure({
			schemaVersion: '1.0.0', binding, selectedRevisions: [], registryId: 'vertical',
			status: 'reviewing', receiptHashes: [receiptHash], reviewOperationIds: [],
		});
	}
	const answer = {
		schemaVersion: '1.0.0', answerId: 'answer-a', interruptId: 'interrupt-a',
		bindingHash, action, findingIds: ['finding-a'],
		evidenceHashes: action === 'refute' ? [f.artifacts.writeJson('claim-evidence', {
			schemaVersion: '1.0.0', bindingHash, findingId: 'finding-a',
			rationale: 'The exact case disproves the finding.',
			evidenceHashes: [f.artifacts.writeText('evidence', 'Reproduction disproves the finding.')],
		})] : [],
		rationale: 'Keep the blocker.', correction: null,
	};
	f.store.createInterrupt({
		runId: f.runId, interruptId: answer.interruptId, kind: 'quality_review', stateHash: H,
		requestArtifact: f.artifacts.writeJson('quality-review', {
			status: 'FAIL', allowedActions: [action], findings: [{ findingId: 'finding-a' }],
		}), createdAt: new Date().toISOString(),
	});
	f.store.quality.bindInterrupt({
		runId: f.runId, interruptId: answer.interruptId, bindingHash,
		findingIds: answer.findingIds, expectedRevisions: [], affectedTaskIds: [],
	});
	const snapshot = { ...f.snapshot, state: 'BLOCKED', pendingInterruptId: answer.interruptId,
		qualityCheckpointBindingHash: bindingHash, qualityCheckpointKind: 'slice' };
	let fail = true;
	const runtime = { ...f.runtime, transition(current, options) {
		if (fail) { fail = false; throw new Error('injected transition crash'); }
		return f.runtime.transition(current, options);
	} };
	const apply = createApplyQualityAnswerNode(runtime);
	await assert.rejects(apply({ snapshot, humanResponse: answer }), /injected transition crash/);
	assert.equal(f.store.getPendingInterrupt(f.runId), null);
	const result = await apply({ snapshot, humanResponse: answer });
	assert.equal(result.snapshot.pendingInterruptId, null);
	if (action === 'refute') {
		assert.equal(result.snapshot.blockedReason, null);
		assert.equal(result.snapshot.state, 'EXECUTING_IMPLEMENTATION');
		assert.equal(f.store.quality.getClosure(f.runId, 'vertical', 0).status, 'accepted');
	} else {
		assert.equal(result.snapshot.blockedReason, 'QUALITY_CONFIRMED');
	}
	const beforeStaleAnswer = f.store.getRun(f.runId);
	await assert.rejects(apply({ snapshot, humanResponse: { ...answer, rationale: 'Changed answer' } }),
		/collision|changed/i);
	assert.deepEqual(f.store.getRun(f.runId), beforeStaleAnswer);
	assert.equal(f.store.quality.getConsumedAnswer(f.runId, answer.interruptId).answerHash, sha256(answer));
});
}

function recordingRuntime(f) {
	return { ...f.runtime, transition(current, options) {
		if (options.effects?.createInterrupt) f.store.createInterrupt(options.effects.createInterrupt);
		return f.runtime.transition(current, options);
	} };
}

async function reservedInterrupt(t, reason) {
	const f = taskQualityFixture(t);
	const binding = { runId: f.runId, approvedSpecHash: H, taskPlanHash: f.snapshot.taskPlanHash,
		qualityPolicyHash: sha256(f.plan.qualityPolicy), checkpointId: 'vertical', checkpointKind: 'slice',
		ownerId: 'vertical', candidateRevision: 0, baseCommitSha: f.base, treeSha: f.tree,
		revisionSetHash: sha256([]), preparationHash: H };
	const bindingHash = sha256(binding);
	const runtime = recordingRuntime(f);
	const blocked = await blockQualityCheckpoint({
		runtime,
		snapshot: { ...f.snapshot, qualityCheckpointBindingHash: bindingHash, qualityCheckpointId: 'vertical', qualityCheckpointKind: 'slice' },
		context: { plan: f.plan, policy: f.plan.qualityPolicy, closure: {
			schemaVersion: '1.0.0', binding, selectedRevisions: [], registryId: 'vertical',
			status: 'reviewing', receiptHashes: [], reviewOperationIds: [],
		}, worktreeDir: f.worktreeDir },
		status: 'INSUFFICIENT_EVIDENCE',
		reason,
	});
	const request = f.artifacts.readJson(blocked.lastError.metadata.requestArtifact);
	return { f, bindingHash, runtime, request };
}

test('@ac AC-05 @case AC-05.2 a consumed stop answer halts without a correction or tree change', async (t) => {
	const reason = 'Reserved files leave 12 serialized bytes, short of the obligated assertions for AC-01.1 in review/page.spec.mjs. Reserved files: review/page.tsx 32 bytes.';
	const { f, bindingHash, runtime, request } = await reservedInterrupt(t, reason);
	assert.deepEqual(request.allowedActions, ['stop']);
	const trees = f.plan.tasks.map((task) => ({ targetTreeSha: task.targetTreeSha, patchHash: task.patchHash }));
	const correction = {
		owners: [{ taskId: 'vertical-task', expectedRevision: 0, editPaths: ['src/a.ts'] }],
		rerunObligationIds: ['visible'], maxSourceEditIterations: 1, expectedBudgetLedgerHash: H,
	};
	const apply = createApplyQualityAnswerNode(runtime);
	const snapshot = { ...f.snapshot, state: 'BLOCKED', pendingInterruptId: request.interruptId,
		qualityCheckpointBindingHash: bindingHash, qualityCheckpointKind: 'slice' };
	await assert.rejects(apply({ snapshot, humanResponse: {
		schemaVersion: '1.0.0', answerId: 'answer-correct', interruptId: request.interruptId, bindingHash,
		findingIds: [request.failureId], action: 'approve-correction', rationale: 'Try a shorter packet.',
		evidenceHashes: [], correction,
	} }), /not permitted/);
	const answer = {
		schemaVersion: '1.0.0', answerId: 'answer-stop', interruptId: request.interruptId, bindingHash,
		findingIds: [request.failureId], action: 'stop', rationale: 'The reserved files leave no room.',
		evidenceHashes: [], correction: null,
	};
	const result = await apply({ snapshot, humanResponse: answer });
	assert.equal(f.store.quality.getCorrection(f.runId, `correction-${sha256(answer).slice(0, 40)}`), null);
	assert.deepEqual(f.plan.tasks.map((task) => ({ targetTreeSha: task.targetTreeSha, patchHash: task.patchHash })), trees);
	assert.deepEqual(f.store.getTaskPlan(f.runId).tasks.map((task) => ({ targetTreeSha: task.targetTreeSha, patchHash: task.patchHash })), trees);
	assert.equal(result.snapshot.pendingInterruptId, null);
	assert.equal(result.snapshot.blockedReason, 'QUALITY_PACKET_STOPPED');
	assert.equal(result.snapshot.lastError.metadata.qualityRecoveryAllowed, false);
	const continuation = computeContinuation(result.snapshot, { qualityAnswerRecorded: true });
	assert.equal(continuation.action, 'stop');
	assert.equal(continuation.reason, 'HALTED');
});

test('@ac AC-05 @case AC-05.3 an oversized implementation source still offers approve-correction', async (t) => {
	const { request } = await reservedInterrupt(t, 'Implementation source exceeds the packet: review/page.tsx is 65537 bytes and 65536 bytes remain');
	assert.deepEqual(request.allowedActions, ['approve-correction']);
});
