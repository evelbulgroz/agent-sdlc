import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { preflightQualityAnswer } from './quality-answer-preflight.ts';
import { blockQualityCheckpoint } from './quality-interrupt.ts';

const H = 'a'.repeat(64);
const LATE = ['late-task'];
const CLOSURE = ['early-task', 'mid-task', 'late-task'];

function ownerPlan(base) {
	const task = (taskId, sliceId, dependsOn, index, authoredPaths) => ({
		taskId, sliceId, dependsOn, title: taskId, targetPackage: 'src', pathPrefixes: ['src'],
		status: 'pending', integrationOrder: index, worktreeSubdir: `worktrees/${taskId}`,
		baseCommitSha: base, authoredPaths, generatedOutputs: [], acceptanceCriteria: [],
		deliveryLayers: ['application'], verificationCommand: ['pnpm', 'test'],
	});
	return {
		schemaVersion: '2.0.0',
		tasks: [
			task('early-task', 'early', [], 0, ['src/create.ts']),
			task('mid-task', 'mid', ['early-task'], 1, ['src/update.ts']),
			task('late-task', 'late', ['mid-task'], 2, ['src/summary.ts']),
			task('bystander-task', 'side', [], 3, ['src/other.ts']),
		],
		slices: [
			{ sliceId: 'early', kind: 'vertical', dependsOn: [] },
			{ sliceId: 'mid', kind: 'vertical', dependsOn: ['early'] },
			{ sliceId: 'late', kind: 'vertical', dependsOn: ['mid'] },
			{ sliceId: 'side', kind: 'vertical', dependsOn: [] },
		],
		integrationOrder: ['early-task', 'mid-task', 'late-task', 'bystander-task'],
		evidenceObligations: [],
	};
}

function selectRevision(f, taskId) {
	const quality = f.store.quality;
	const artifactHash = f.artifacts.writeJson('fixture-task-verification', { taskId, exitCode: 0 });
	const receiptHash = quality.saveVerificationReceipt({
		schemaVersion: '1.0.0', runId: f.runId, taskId, executionRevision: 0, treeSha: f.tree,
		command: ['pnpm', 'test'], artifactHash, exitCode: 0, status: 'passed',
	});
	quality.saveTaskRevision({
		schemaVersion: '1.0.0', runId: f.runId, taskPlanHash: f.snapshot.taskPlanHash, taskId,
		executionRevision: 0, correctionId: null, parentTreeSha: f.tree, targetTreeSha: f.tree,
		patchHash: sha256(taskId), parentRevisionSetHash: sha256([]), status: 'completed',
		receiptHashes: [receiptHash],
	});
	quality.selectTaskRevision(f.runId, taskId, 0);
}

function recordingRuntime(f) {
	return { ...f.runtime, transition(current, options) {
		if (options.effects?.createInterrupt) f.store.createInterrupt(options.effects.createInterrupt);
		return f.runtime.transition(current, options);
	} };
}

async function blockOwners(t, findings, { skip = [] } = {}) {
	const f = taskQualityFixture(t);
	const plan = ownerPlan(f.base);
	f.store.getTaskPlan = () => plan;
	for (const taskId of plan.integrationOrder) {
		if (!skip.includes(taskId)) selectRevision(f, taskId);
	}
	const binding = {
		runId: f.runId, approvedSpecHash: H, taskPlanHash: f.snapshot.taskPlanHash,
		qualityPolicyHash: sha256(f.plan.qualityPolicy), checkpointId: 'late', checkpointKind: 'slice',
		ownerId: 'late', candidateRevision: 0, baseCommitSha: f.base, treeSha: f.tree,
		revisionSetHash: sha256([]), preparationHash: H,
	};
	const bindingHash = sha256(binding);
	const runtime = recordingRuntime(f);
	const blocked = await blockQualityCheckpoint({
		runtime,
		snapshot: {
			...f.snapshot, qualityCheckpointBindingHash: bindingHash, qualityCheckpointId: 'late',
			qualityCheckpointKind: 'slice',
		},
		context: {
			plan, policy: f.plan.qualityPolicy, worktreeDir: f.worktreeDir,
			closure: {
				schemaVersion: '1.0.0', binding, selectedRevisions: [], registryId: 'late',
				status: 'reviewing', receiptHashes: [], reviewOperationIds: [],
			},
		},
		status: 'PREFLIGHT_FAILED',
		reason: 'Canonical slice preflight failed for the bound quality candidate',
		findings,
	});
	const request = f.artifacts.readJson(blocked.lastError.metadata.requestArtifact);
	assert.equal(f.store.getInterrupt(request.interruptId).kind, 'quality_review');
	assert.deepEqual(request.allowedActions, ['approve-correction']);
	return {
		f, plan, runtime, blocked, request, bindingHash,
		stored: f.store.quality.getInterruptBinding(f.runId, request.interruptId),
	};
}

function assertOwners(stored, taskIds) {
	assert.deepEqual(stored.affectedTaskIds, taskIds);
	assert.deepEqual(stored.expectedRevisions, taskIds.map((taskId) => ({ taskId, executionRevision: 0 })));
}

function qualityFailure(targetPaths) {
	return { classification: 'quality_failure', targetPaths };
}

test('@ac AC-01 @case AC-01.1 a pathless clone names the earlier authors and their dependents', async (t) => {
	const { stored } = await blockOwners(t, [
		qualityFailure(['src/create.ts', 'src/update.ts', 'src']),
	]);
	assertOwners(stored, CLOSURE);
});

test('@ac AC-01 @case AC-01.2 a directory targetPath keeps the checkpoint slice', async (t) => {
	const { stored } = await blockOwners(t, [qualityFailure(['src'])]);
	assertOwners(stored, LATE);
});

test('@ac AC-01 @case AC-01.3 a path finding ignores its own targetPaths', async (t) => {
	const { stored } = await blockOwners(t, [{
		classification: 'quality_failure', path: 'src/summary.ts', targetPaths: ['src/create.ts'],
	}]);
	assertOwners(stored, LATE);
});

test('@ac AC-01 @case AC-01.4 pathless quality failures union their targetPaths', async (t) => {
	const { stored } = await blockOwners(t, [
		qualityFailure(['src/create.ts']),
		qualityFailure(['src/update.ts']),
	]);
	assertOwners(stored, CLOSURE);
});

test('@ac AC-01 @case AC-01.5 a pathless sibling still adds its authored file', async (t) => {
	const { stored } = await blockOwners(t, [
		{ classification: 'quality_failure', path: 'src/summary.ts' },
		qualityFailure(['src/create.ts']),
	]);
	assertOwners(stored, CLOSURE);
});

test('@ac AC-01 @case AC-01.6 another classification ignores targetPaths', async (t) => {
	for (const finding of [
		{ classification: 'test_failure', targetPaths: ['src/create.ts'] },
		{ targetPaths: ['src/create.ts'] },
	]) {
		const { stored } = await blockOwners(t, [finding]);
		assertOwners(stored, LATE);
	}
});

test('@ac AC-01 @case AC-01.7 missing or empty targetPaths keep the checkpoint slice', async (t) => {
	for (const finding of [
		{ classification: 'quality_failure' },
		qualityFailure([]),
		qualityFailure('src/create.ts'),
		qualityFailure(null),
		qualityFailure([1]),
	]) {
		const { stored } = await blockOwners(t, [finding]);
		assertOwners(stored, LATE);
	}
});

test('@ac AC-01 @case AC-01.8 only an exact authored path selects an owner', async (t) => {
	const { stored } = await blockOwners(t, [qualityFailure([
		'src/', './src/create.ts', '/src/create.ts', 'src/create.ts/', 'src/create.tsx',
	])]);
	assertOwners(stored, LATE);
});

test('@ac AC-01 @case AC-01.9 a partial targetPaths match keeps the authored task', async (t) => {
	const { stored } = await blockOwners(t, [qualityFailure(['', 1, 'src/create.ts'])]);
	assertOwners(stored, CLOSURE);
});

test('@ac AC-01 @case AC-01.10 a task with no revision is left out of the binding', async (t) => {
	const { f, stored } = await blockOwners(t, [qualityFailure(['src/create.ts'])], { skip: ['early-task'] });
	assertOwners(stored, ['mid-task', 'late-task']);
	assert.equal(f.store.quality.getCurrentTaskRevision(f.runId, 'early-task'), null);
});

function correctionAnswer(opened, editPath) {
	return {
		schemaVersion: '1.0.0', answerId: 'answer-owners', interruptId: opened.request.interruptId,
		bindingHash: opened.bindingHash, findingIds: opened.request.findings.map((entry) => entry.findingId),
		action: 'approve-correction', rationale: 'Edit the cloned file.', evidenceHashes: [],
		correction: {
			owners: [{ taskId: 'early-task', expectedRevision: 0, editPaths: [editPath] }],
			rerunObligationIds: [], maxSourceEditIterations: 1,
			expectedBudgetLedgerHash: opened.f.store.quality.budgetHash(opened.f.runId),
		},
	};
}

test('@ac AC-02 @case AC-02.1 approve-correction accepts the earlier authored file', async (t) => {
	const opened = await blockOwners(t, [qualityFailure(['src/create.ts', 'src/update.ts', 'src'])]);
	assertOwners(opened.stored, CLOSURE);
	assert.doesNotThrow(() => preflightQualityAnswer(
		opened.runtime, opened.blocked, correctionAnswer(opened, 'src/create.ts'),
	));
});

test('@ac AC-02 @case AC-02.2 approve-correction rejects another task file', async (t) => {
	const opened = await blockOwners(t, [qualityFailure(['src/create.ts', 'src/update.ts', 'src'])]);
	assert.throws(
		() => preflightQualityAnswer(opened.runtime, opened.blocked, correctionAnswer(opened, 'src/summary.ts')),
		(error) => error instanceof SdlcError && error.code === 'PATH_CONTAINMENT_VIOLATION',
	);
});
