import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeContinuation } from '../cli/continuation.ts';
import { makePreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { SdlcWorkflowRuntime } from './graph.ts';
import { qualityParentRevisionHash } from './quality-checkpoints.ts';
import { activatePreflightQualityRepair } from './preflight-quality-repair-activate.ts';
import { stagePreflightQualityRepair } from './preflight-quality-repair-stage.ts';
import { runApprovedQualityCorrection } from './quality-correction-runner.ts';
import { consumePreflightRepairDecision } from './preflight-repair-decision.ts';
import { preflightRepairBudget, preflightSemanticAttempt, semanticAttemptAdmission } from './semantic-repair-accounting.ts';
import { repairTotals } from '../persistence/implementation-attempts.ts';

function fixture(t, { recordDecision = true, versionedRepairs = false } = {}) {
	const f = taskQualityFixture(t, { withConsumer: true, versionedRepairs });
	f.store.saveAuthorization(f.auth);
	const q = f.store.quality;
	for (const task of f.plan.tasks) {
		const artifactHash = f.artifacts.writeJson('fixture-task-verification', { taskId: task.taskId, exitCode: 0 });
		const receiptHash = q.saveVerificationReceipt({ schemaVersion: '1.0.0', runId: f.runId,
			taskId: task.taskId, executionRevision: 0, treeSha: f.tree, command: task.verificationCommand,
			artifactHash, exitCode: 0, status: 'passed' });
		q.saveTaskRevision({ schemaVersion: '1.0.0', runId: f.runId, taskPlanHash: f.snapshot.taskPlanHash,
			taskId: task.taskId, executionRevision: 0, correctionId: null, parentTreeSha: f.tree, targetTreeSha: f.tree,
			patchHash: crypto.createHash('sha256').digest('hex'),
			parentRevisionSetHash: qualityParentRevisionHash(f.plan, task.taskId, q.listCurrentTaskRevisions(f.runId)),
			status: 'completed', receiptHashes: [receiptHash] });
		q.selectTaskRevision(f.runId, task.taskId, 0);
	}
	f.runtime.transition = (current, options) => SdlcWorkflowRuntime.prototype.transition.call(f.runtime, current, options);
	const failureArtifactHash = f.artifacts.writeJson('failed-preflight', { classification: 'test_failure' });
	const diagnostic = { pass: false, paths: ['src/b.ts'], testFile: 'src/b.spec.mjs',
		candidateTreeSha: f.tree, failedArgv: ['npm', 'test'] };
	const card = makePreflightRepairCard({ runId: f.runId, runtimeRevision: 1, candidateTreeSha: f.tree,
		failedArgv: diagnostic.failedArgv, diagnostic, failureArtifactHash, tasks: f.store.getTaskPlan(f.runId).tasks,
		allowedPackages: f.auth.allowedPackages, allowedPathPrefixes: f.auth.allowedPathPrefixes,
		protectedPaths: [], highRiskPaths: [], allowedOperations: f.auth.allowedOperations,
		runRemaining: f.auth.maxSemanticRepairs, taskRemaining: versionedRepairs ? 1 : 2 });
	assert.ok(card);
	const pending = f.runtime.transition(f.store.getRun(f.runId), {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'fixture-offer',
		updates: { approvedSpecHash: f.snapshot.approvedSpecHash, approvedPlanPolicyHash: f.snapshot.approvedPlanPolicyHash,
			taskPlanHash: f.snapshot.taskPlanHash, taskPlanFrozen: true, draftArtifact: f.snapshot.draftArtifact,
			targetTreeSha: f.tree, integrationWorktreePath: f.rootDir, blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', message: 'approval required',
				metadata: { preflightRepairCard: card, failurePacketArtifact: failureArtifactHash } } }, payload: {},
	});
	if (versionedRepairs) {
		const approved = consumePreflightRepairDecision({ runtime: f.runtime, snapshot: pending,
			response: { action: 'approve-preflight-repair', bindingHash: card.bindingHash } });
		return { f, card, pending, approved };
	}
	f.store.updateTaskStatus(f.runId, card.binding.taskId, { repairCount: 1 });
	const approved = f.runtime.transition(pending, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'fixture-decision',
		updates: { blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED', semanticRepairsCount: 1,
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED', message: 'approved',
				metadata: { ...pending.lastError.metadata, preflightRepairConsumed: true,
					preflightRepairAction: 'approve-preflight-repair' } } },
		payload: recordDecision ? { preflightRepairConsumed: true, action: 'approve-preflight-repair',
			bindingHash: card.bindingHash, taskId: card.binding.taskId } : {},
	});
	return { f, card, pending, approved };
}

test('versioned checkpoint repair debits only at edit admission, even after invalidating the selected revision', t => {
	const { f, card, approved } = fixture(t, { versionedRepairs: true });
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const activated = activatePreflightQualityRepair({ runtime: f.runtime, snapshot: staged });
	const task = f.store.getTask(f.runId, card.binding.taskId);
	assert.equal(task.status, 'pending');
	assert.deepEqual(repairTotals(f.store, f.runId), { attempts: 0, debits: 0 });
	const budget = () => preflightRepairBudget(f.store, activated, f.auth.maxSemanticRepairs, task, 'executed', card);
	assert.equal(budget().valid, false);
	const attempt = preflightSemanticAttempt(card);
	semanticAttemptAdmission(f.runtime, activated, attempt);
	assert.equal(budget().valid, true);
	assert.throws(() => semanticAttemptAdmission(f.runtime, activated, attempt), /cannot be dispatched again/);
	assert.deepEqual(repairTotals(f.store, f.runId), { attempts: 1, debits: 1 });
	assert.deepEqual(repairTotals(f.store, f.runId, task.taskId), { attempts: 0, debits: 0 });
});

test('checkpoint repair stages an immutable approved basis without changing revisions or spending again', t => {
	const { f, card, pending, approved } = fixture(t);
	const selections = f.store.quality.listRevisionSelections(f.runId);
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: pending }), /current approved binding/);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const artifact = staged.lastError.metadata.preflightQualityRepairBasisArtifact;
	const record = f.artifacts.readJson(artifact);
	assert.equal(record.bindingHash, card.bindingHash);
	assert.equal(record.failureArtifactHash, card.binding.failureArtifactHash);
	assert.equal(record.basis.candidateTreeSha, f.tree);
	assert.equal(record.basis.ownerTaskId, 'consumer-task');
	assert.deepEqual(record.basis.affectedTaskIds, ['consumer-task']);
	assert.deepEqual(f.store.quality.listRevisionSelections(f.runId), selections);
	assert.equal(staged.semanticRepairsCount, 1);
	assert.equal(computeContinuation(staged).action, 'stop');
	assert.equal(f.store.getTask(f.runId, 'consumer-task').repairCount, 1);
	assert.equal(f.artifacts.readJson(card.binding.failureArtifactHash).classification, 'test_failure');
	assert.equal(stagePreflightQualityRepair({ runtime: f.runtime, snapshot: staged }).runtimeRevision, staged.runtimeRevision);
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved }), /current approved binding/);
	const store = new RuntimeStore(path.join(path.dirname(f.artifacts.artifactsDir), 'runtime.sqlite'));
	try {
		store.getAuthorization = () => f.auth;
		const runtime = { ...f.runtime, runtimeStore: store,
			artifactStore: new ArtifactStore({ artifactsDir: f.artifacts.artifactsDir, runtimeStore: store }) };
		runtime.transition = (current, options) => SdlcWorkflowRuntime.prototype.transition.call(runtime, current, options);
		assert.equal(store.getRun(f.runId).lastError.metadata.preflightQualityRepairBasisArtifact, artifact);
		assert.deepEqual(stagePreflightQualityRepair({ runtime, snapshot: store.getRun(f.runId) }), staged);
	} finally { store.close(); }
});

test('candidate drift or a failed staging transition preserves the consumed decision', t => {
	const { f, card, approved } = fixture(t);
	const source = path.join(f.rootDir, 'src/a.ts');
	const original = fs.readFileSync(source);
	fs.writeFileSync(source, 'export const value = 99;\n');
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved }), /candidate|mismatch/i);
	fs.writeFileSync(source, original);
	const transition = f.runtime.transition;
	f.runtime.transition = () => { throw new Error('injected staging interruption'); };
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved }), /injected staging interruption/);
	f.runtime.transition = transition;
	const current = f.store.getRun(f.runId);
	assert.equal(current.runtimeRevision, approved.runtimeRevision);
	assert.equal(current.semanticRepairsCount, 1);
	assert.equal(current.lastError.metadata.preflightQualityRepairBasisArtifact, undefined);
	assert.equal(f.store.getTask(f.runId, card.binding.taskId).repairCount, 1);
	assert.equal(f.store.quality.listRevisionSelections(f.runId).every(entry => entry.eligible), true);
	assert.ok(stagePreflightQualityRepair({ runtime: f.runtime, snapshot: current }).lastError.metadata.preflightQualityRepairBasisArtifact);
});

test('checkpoint repair refuses to reuse a basis after the quality budget changes', t => {
	const { f, approved } = fixture(t);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	f.store.quality.reserveBudget(f.runId, { operationId: 'other-operation', kind: 'execution',
		checkpointId: 'task:enable-task', candidateRevision: 0, status: 'reserved' });
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: staged }), /current approved binding/);
	assert.equal(f.store.getRun(f.runId).runtimeRevision, staged.runtimeRevision);
	assert.equal(f.store.getRun(f.runId).semanticRepairsCount, 1);
});

test('checkpoint repair requires the durable matching operator decision', t => {
	const { f, approved } = fixture(t, { recordDecision: false });
	assert.throws(() => stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved }), /current approved binding/);
	assert.equal(f.store.getRun(f.runId).runtimeRevision, approved.runtimeRevision);
	assert.equal(f.store.quality.listRevisionSelections(f.runId).every(entry => entry.eligible), true);
});

test('checkpoint repair atomically invalidates only affected revisions without permitting premature selection', async t => {
	const { f, approved } = fixture(t);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const prior = f.store.quality.getCurrentTaskRevision(f.runId, 'consumer-task');
	const unaffected = f.store.quality.getCurrentTaskRevision(f.runId, 'vertical-task');
	const activated = activatePreflightQualityRepair({ runtime: f.runtime, snapshot: staged });
	const id = activated.lastError.metadata.preflightQualityCorrectionId;
	const correction = f.store.quality.getCorrection(f.runId, id);
	assert.equal(correction.source, 'preflight');
	assert.equal(correction.status, 'invalidated');
	assert.deepEqual(correction.binding.affectedTaskIds, ['consumer-task']);
	assert.deepEqual(f.store.quality.listRevisionSelections(f.runId).map(row => [row.taskId, row.eligible]), [
		['consumer-task', false], ['enable-task', true], ['vertical-task', true],
	]);
	assert.equal(f.store.quality.getVerificationReceipt(f.runId, prior.receiptHashes[0]), null);
	assert.ok(f.store.quality.getVerificationReceipt(f.runId, unaffected.receiptHashes[0]));
	assert.equal(computeContinuation(activated).action, 'stop');
	assert.equal(activatePreflightQualityRepair({ runtime: f.runtime, snapshot: activated }).runtimeRevision,
		activated.runtimeRevision);
	assert.throws(() => f.store.quality.completeCorrection({ runId: f.runId, correctionId: id,
		expectedBudgetLedgerHash: f.store.quality.budgetHash(f.runId), stagedRevisions: [], closures: [] }),
	/candidate-bound quality selection/);
	await assert.rejects(runApprovedQualityCorrection({ runtime: f.runtime, snapshot: activated,
		answer: { correction: {} }, correctionId: id }), /repair evidence missing|Quality correction/);
	const store = new RuntimeStore(path.join(path.dirname(f.artifacts.artifactsDir), 'runtime.sqlite'));
	try {
		store.getAuthorization = () => f.auth;
		const runtime = { ...f.runtime, runtimeStore: store,
			artifactStore: new ArtifactStore({ artifactsDir: f.artifacts.artifactsDir, runtimeStore: store }) };
		runtime.transition = (current, options) => SdlcWorkflowRuntime.prototype.transition.call(runtime, current, options);
		assert.deepEqual(activatePreflightQualityRepair({ runtime, snapshot: store.getRun(f.runId) }), activated);
	} finally { store.close(); }
	assert.equal(f.store.getRun(f.runId).semanticRepairsCount, 1);
});

test('failed quality activation rolls back correction and evidence invalidation', t => {
	const { f, approved } = fixture(t);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const transition = f.runtime.transition;
	f.runtime.transition = () => { throw new Error('injected activation interruption'); };
	assert.throws(() => activatePreflightQualityRepair({ runtime: f.runtime, snapshot: staged }), /injected activation interruption/);
	f.runtime.transition = transition;
	assert.equal(f.store.getRun(f.runId).runtimeRevision, staged.runtimeRevision);
	assert.equal(f.store.quality.listRevisionSelections(f.runId).every(row => row.eligible), true);
	assert.equal(f.store.quality.hasIncompleteCorrection(f.runId), false);
	const activated = activatePreflightQualityRepair({ runtime: f.runtime, snapshot: staged });
	assert.equal(f.store.quality.getCorrection(f.runId, activated.lastError.metadata.preflightQualityCorrectionId).status, 'invalidated');
});

test('quality activation rejects changed authorization or selected revisions', t => {
	const { f, approved } = fixture(t);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const artifact = staged.lastError.metadata.preflightQualityRepairBasisArtifact;
	f.store.saveAuthorization({ ...f.auth, maxSemanticRepairs: f.auth.maxSemanticRepairs - 1 });
	assert.throws(() => f.store.quality.beginPreflightQualityCorrection(f.runId, artifact, () => {}), /authorization or quality budget changed/);
	f.store.saveAuthorization(f.auth);
	f.store.database.prepare('UPDATE quality_current_revisions SET eligible=0 WHERE run_id=? AND task_id=?')
		.run(f.runId, 'consumer-task');
	assert.throws(() => f.store.quality.beginPreflightQualityCorrection(f.runId, artifact, () => {}), /selected revision changed/);
	assert.equal(f.store.quality.hasIncompleteCorrection(f.runId), false);
	assert.equal(f.store.getRun(f.runId).runtimeRevision, staged.runtimeRevision);
});

test('quality correction rejects a corrupt basis or changed candidate before invalidating anything', t => {
	const { f, approved } = fixture(t);
	const staged = stagePreflightQualityRepair({ runtime: f.runtime, snapshot: approved });
	const artifact = staged.lastError.metadata.preflightQualityRepairBasisArtifact;
	const artifactPath = path.join(f.artifacts.artifactsDir, `${artifact}.json`);
	const originalArtifact = fs.readFileSync(artifactPath);
	fs.writeFileSync(artifactPath, '{}\n');
	assert.throws(() => f.store.quality.beginPreflightQualityCorrection(f.runId, artifact, () => {}), /artifact corrupt/);
	fs.writeFileSync(artifactPath, originalArtifact);
	const source = path.join(f.rootDir, 'src/a.ts');
	const originalSource = fs.readFileSync(source);
	fs.writeFileSync(source, 'export const value = 99;\n');
	assert.throws(() => f.store.quality.beginPreflightQualityCorrection(f.runId, artifact, () => {}), /candidate|mismatch/i);
	fs.writeFileSync(source, originalSource);
	assert.throws(() => f.store.quality.beginPreflightQualityCorrection(f.runId, artifact, () => {}), /activation transition missing/);
	assert.equal(f.store.quality.listRevisionSelections(f.runId).every(row => row.eligible), true);
	assert.equal(f.store.quality.hasIncompleteCorrection(f.runId), false);
	const activated = activatePreflightQualityRepair({ runtime: f.runtime, snapshot: staged });
	assert.equal(f.store.quality.getCorrection(f.runId, activated.lastError.metadata.preflightQualityCorrectionId).status, 'invalidated');
});
