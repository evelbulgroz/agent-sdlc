import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { repairTotals } from '../persistence/implementation-attempts.ts';
import { sha256 } from '../policy/contracts.ts';
import { admitFirstPinnedImplementationApi } from '../workflow/pinned-api-authority.ts';
import { buildPinnedTaskBrief } from '../workflow/pinned-task-brief.ts';

export function qualifyFixturePredecessor({ runtime, active, plan, parentTreeSha, candidateTree, outOfScope }) {
	const { runtimeStore: store } = runtime;
	const { quality } = store;
	const { runId, taskPlanHash, approvedSpecHash } = active;
	const [producer, consumer] = plan.tasks;
	const taskId = consumer.taskId;
	const build = () => buildPinnedTaskBrief(runtime, active, { taskId, candidateTree });
	const reason = expected => error => error.metadata?.reason === expected;
	const patch = execFileSync('git', ['diff-tree', '-r', '-p', '--binary', parentTreeSha, candidateTree], { cwd: runtime.rootDir });
	const patchHash = createHash('sha256').update(patch).digest('hex');
	const receipt = (executionRevision, treeSha) => quality.saveVerificationReceipt({
		schemaVersion: '1.0.0', runId, taskId: producer.taskId, executionRevision, treeSha, command: producer.verificationCommand,
		artifactHash: runtime.artifactStore.writeJson('fixture-task-verification', { executionRevision, treeSha }),
		exitCode: 0, status: 'passed',
	});
	const revision = (executionRevision, targetTreeSha = candidateTree) => quality.saveTaskRevision({
		schemaVersion: '1.0.0', runId, taskPlanHash, taskId: producer.taskId, executionRevision, correctionId: null,
		parentTreeSha, targetTreeSha, patchHash, parentRevisionSetHash: sha256([]), status: 'completed',
		receiptHashes: [receipt(executionRevision, targetTreeSha)],
	});
	assert.throws(build, reason('PARENT_REVISION_NOT_SELECTED'));
	const original = revision(0);
	quality.selectTaskRevision(runId, producer.taskId, 0);
	assert.throws(build, reason('PARENT_SLICE_NOT_ELIGIBLE'));
	const saveClosure = selected => {
		const { executionRevision, receiptHashes } = selected;
		const selectedRevisions = [{ taskId: producer.taskId, executionRevision, patchHash }];
		const binding = {
			runId, approvedSpecHash, taskPlanHash, qualityPolicyHash: plan.qualityPolicyHash, checkpointId: `fixture-enable-${executionRevision}`,
			checkpointKind: 'enabling', ownerId: producer.sliceId, candidateRevision: executionRevision,
			baseCommitSha: plan.baseCommitSha, treeSha: candidateTree, revisionSetHash: sha256(selectedRevisions),
			preparationHash: sha256('fixture-preparation'),
		};
		quality.registerWorktree({ runId, registryId: binding.checkpointId, kind: 'enabling', ownerId: producer.sliceId,
			relativePath: `worktrees/${binding.checkpointId}`, bindingHash: sha256(binding), sourceHash: sha256(candidateTree) });
		quality.saveClosure({ schemaVersion: '1.0.0', binding, selectedRevisions, registryId: binding.checkpointId,
			status: 'verified', receiptHashes, reviewOperationIds: [] });
	};
	saveClosure(original);
	assert.doesNotThrow(build);
	store.updateTaskStatus(runId, taskId, { parentTreeSha: outOfScope });
	try {
		assert.throws(() => buildPinnedTaskBrief(runtime, active, { taskId, candidateTree: outOfScope }), reason('PARENT_TREE_MISMATCH'));
	} finally { store.updateTaskStatus(runId, taskId, { parentTreeSha: candidateTree }); }
	const replacement = revision(1);
	return {
		switchSelection: () => quality.selectTaskRevision(runId, producer.taskId, 1),
		restoreSelection: () => quality.selectTaskRevision(runId, producer.taskId, 0),
		async verifyAssessmentFence(raw, admission, brief) {
			const request = { ...raw, operationId: 'parent-drift', prompt: brief.content, attribution: { ...raw.attribution, taskId } };
			try {
				await assert.rejects(admitFirstPinnedImplementationApi(store, active, request, {
					...admission, attemptId: 'parent-drift-attempt', brief,
					async assess(exact, authorize) {
						assert.equal(authorize(exact), true);
						quality.selectTaskRevision(runId, producer.taskId, 1);
						saveClosure(replacement);
						assert.doesNotThrow(build);
						return { fits: true };
					},
				}), { code: 'OPERATION_NOT_PERMITTED' });
			} finally { quality.selectTaskRevision(runId, producer.taskId, 0); }
			assert.deepEqual(repairTotals(store, runId, taskId), { attempts: 0, debits: 0 });
		},
	};
}
