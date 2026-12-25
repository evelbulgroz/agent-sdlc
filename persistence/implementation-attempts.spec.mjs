import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { createEvent } from '../policy/contracts.ts';
import { claimImplementationAttempt, readImplementationAttempt, repairTotals } from './implementation-attempts.ts';
import { RuntimeStore } from './runtime-store.ts';

const now = new Date('2026-12-01T10:00:00.000Z');
const runId = '2026-12-01-repair-journal';
const hash = 'a'.repeat(64);
const tree = 'b'.repeat(40);

function fixture(t, { versioned = true, maxSemanticRepairs = 1 } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-attempts-'));
	const databasePath = path.join(dir, 'runtime.sqlite');
	const store = new RuntimeStore(databasePath);
	t.after(() => { if (!store.closed) store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
	const auth = createDefaultAuthorizationEnvelope({ runId, approvedSpecHash: hash, repositoryId: 'fixture/repo',
		rootDir: dir, baseCommitSha: tree, allowedPackages: ['src'], allowedPathPrefixes: ['src'], maxSemanticRepairs, now });
	const state = {
		schemaVersion: '1.0.0', runId, threadId: 'thread', runtimeRevision: 0,
		state: 'EXECUTING_IMPLEMENTATION', goalArtifact: hash, draftArtifact: null, draftHash: null,
		completeness: { complete: false, missingFields: [], ambiguousFields: [] }, pendingInterruptId: null,
		approvedSpecHash: hash, approvedPlanPolicyHash: auth.approvedPlanPolicyHash, modelOperations: [],
		workflowHash: hash, roleHash: hash, promptPolicyHash: hash, capabilitySetHash: hash, evaluatorSetHash: hash,
		completenessHash: null, activeModelOperationId: null, activeProposalArtifact: null, interviewRound: 0,
		specApprovalAttempt: 0, specCriticRepairPending: false, taskPlanFrozen: true, taskPlanHash: auth.approvedPlanPolicyHash,
		activeGeneration: 0, createdAt: now.toISOString(), updatedAt: now.toISOString(),
		...(versioned ? { repairAccountingVersion: '1.0.0' } : {}),
	};
	store.initializeRun(state, createEvent({ eventType: 'RUN_INITIALIZED', runId, state, runtimeRevision: 0,
		causalId: 'initial', input: { goalArtifact: hash }, output: { draftArtifact: null },
		payload: { goalArtifact: hash, draftArtifact: null }, now }));
	store.saveAuthorization(auth);
	const integrationOrder = ['task-a', 'task-b', 'task-zero'];
	store.saveTaskPlan({ schemaVersion: '1.0.0', runId, baseCommitSha: tree,
		planPolicyHash: auth.approvedPlanPolicyHash, integrationOrder, isParallel: false, createdAt: now.toISOString(),
		tasks: integrationOrder.map((taskId, index) => ({ taskId, title: taskId,
			targetPackage: 'src', status: 'in_progress', integrationOrder: index,
			pathPrefixes: ['src'], dependsOn: [], worktreeSubdir: `worktrees/${taskId}`, baseCommitSha: tree,
			...(taskId === 'task-zero' ? { maxAutonomousRepairs: 0 } : {}),
		})),
	});
	return { store, databasePath };
}

function attempt(taskId, attemptId, extras = {}) {
	return { runId, taskId, attemptId, phase: 'task', runtimeRevision: 0, inputTree: tree, ...extras };
}

function transition(store, state, eventType, updates = {}) {
	const current = store.getRun(runId);
	const next = { ...current, ...updates, state, runtimeRevision: current.runtimeRevision + 1 };
	return store.saveTransition(current.runtimeRevision, next, createEvent({
		runId, eventType, state: next, runtimeRevision: next.runtimeRevision, payload: {},
		causalId: `transition:${next.runtimeRevision}`, now,
	}));
}

test('task-local allowances are independent and an approved post-task edit spends only the run allowance', t => {
	const { store } = fixture(t);
	for (const taskId of ['task-a', 'task-b']) {
		const claimed = [0, 1, 2].map(n => claimImplementationAttempt(store, attempt(taskId, `${taskId}-${n}`), now));
		assert.deepEqual(claimed.map(row => row.debited), [false, true, true]);
		assert.throws(() => claimImplementationAttempt(store, attempt(taskId, `${taskId}-3`), now), /budget exhausted/);
	}
	assert.equal(claimImplementationAttempt(store, attempt('task-zero', 'zero-initial'), now).debited, false);
	assert.throws(() => claimImplementationAttempt(store, attempt('task-zero', 'zero-retry'), now), /budget exhausted/);
	assert.deepEqual(repairTotals(store, runId), { attempts: 0, debits: 0 });

	const semantic = attempt('task-zero', 'approved', { phase: 'semantic', approvalDigest: hash });
	assert.throws(() => claimImplementationAttempt(store, semantic, now), /task lifecycle/);
	store.updateTaskStatus(runId, 'task-zero', { status: 'completed' });
	transition(store, 'ESCALATED', 'RUN_BLOCKED');
	assert.equal(claimImplementationAttempt(store, { ...semantic, runtimeRevision: 1 }, now).debited, true);
	assert.throws(() => claimImplementationAttempt(store, { ...semantic, attemptId: 'new-edit', runtimeRevision: 1 }, now), /budget exhausted/);
	assert.deepEqual(repairTotals(store, runId, 'task-zero'), { attempts: 1, debits: 0 });
	assert.deepEqual(repairTotals(store, runId), { attempts: 1, debits: 1 });
});

test('restart and generation change retain the debit and do not grant a replayed dispatch', t => {
	const { store, databasePath } = fixture(t);
	const original = attempt('task-a', 'original');
	claimImplementationAttempt(store, original, now);
	transition(store, 'ESCALATED', 'RUN_BLOCKED');
	transition(store, 'EXECUTING_IMPLEMENTATION', 'RESUME_FROM_ESCALATION', { activeGeneration: 1 });
	store.close();
	const resumed = new RuntimeStore(databasePath);
	try {
		assert.deepEqual(claimImplementationAttempt(resumed, original, now), { disposition: 'already-claimed', debited: false });
		assert.throws(() => claimImplementationAttempt(resumed, { ...original, inputTree: 'c'.repeat(40) }, now), /different binding/);
		assert.throws(() => claimImplementationAttempt(resumed, attempt('task-a', 'stale'), now), /Runtime changed/);
		const next = attempt('task-a', 'new-generation', { runtimeRevision: 2 });
		assert.deepEqual(claimImplementationAttempt(resumed, next, now), { disposition: 'claimed', debited: true });
		assert.deepEqual(readImplementationAttempt(resumed, runId, next.attemptId), { input: next, debited: true });
	} finally { resumed.close(); }
});

test('invalid input, absent authority and rolled-back claims cannot consume the budget', t => {
	const { store } = fixture(t, { maxSemanticRepairs: 0 });
	const request = attempt('task-a', 'initial');
	assert.throws(() => claimImplementationAttempt(store, { ...request, taskId: '' }, now), /binding is invalid/);
	assert.throws(() => claimImplementationAttempt(store, { ...request, taskId: null }, now), /binding is invalid/);
	assert.throws(() => claimImplementationAttempt(store, { ...request, taskId: 'not-in-plan' }, now),
		{ code: 'INVALID_INPUT', message: /not in the frozen plan/ });
	assert.throws(() => claimImplementationAttempt(store, request, new Date('2026-12-03')), /current run authorization/);
	assert.throws(() => store.transaction(() => {
		claimImplementationAttempt(store, request, now);
		throw new Error('injected interruption');
	}), /injected interruption/);
	assert.deepEqual(repairTotals(store, runId, 'task-a'), { attempts: 0, debits: 0 });
	store.updateTaskStatus(runId, 'task-a', { status: 'completed' });
	transition(store, 'ESCALATED', 'RUN_BLOCKED');
	assert.throws(() => claimImplementationAttempt(store, { ...request, runtimeRevision: 1,
		phase: 'semantic', approvalDigest: hash }, now), /budget exhausted/);
	assert.deepEqual(repairTotals(store, runId), { attempts: 0, debits: 0 });
});

test('legacy runs cannot start or switch into the new accounting contract', t => {
	const { store } = fixture(t, { versioned: false });
	assert.throws(() => claimImplementationAttempt(store, attempt('task-a', 'initial'), now), /versioned frozen run/);
	assert.throws(() => transition(store, 'ESCALATED', 'RUN_BLOCKED', { repairAccountingVersion: '1.0.0' }), /cannot change during a run/);
	assert.equal(store.getRun(runId).repairAccountingVersion, undefined);
});
