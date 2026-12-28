import assert from 'node:assert/strict';
import test from 'node:test';

import { makeFixture } from '../testing/test-support.mjs';
import { createEvent } from '../policy/contracts.ts';
import { assembleStatusResult } from '../cli/status-result.ts';

const OUTPUT_TAIL = 'candidate check failed\n'.repeat(4);
const LAST_ERROR = {
	code: 'TASK_EXECUTION_FAILED',
	message: 'Pinned check failed',
	metadata: { taskId: 'task-1', reason: 'PINNED_CHECK_CANDIDATE_FAILED', outputTail: OUTPUT_TAIL },
};

function moveRun(fixture, state, extra = {}) {
	const initial = fixture.store.getRun(fixture.runId);
	const next = { ...initial, state, runtimeRevision: initial.runtimeRevision + 1, updatedAt: new Date().toISOString(), ...extra };
	const payload = { reason: 'TEST' };
	fixture.store.saveTransition(initial.runtimeRevision, next, createEvent({
		eventType: state === 'FAILED' ? 'RUN_FAILED' : 'RUN_BLOCKED', runId: fixture.runId,
		runtimeRevision: next.runtimeRevision, state: next, input: initial, output: payload,
		causalId: `${fixture.runId}:${state}`, payload,
	}));
	return next;
}

function recordSucceeded(fixture, withArtifact = true) {
	const outputArtifact = withArtifact ? fixture.artifacts.writeText('codex-output', 'candidate output') : null;
	fixture.store.recordModelOperation({
		operationId: 'codex:task-1:0:op', runId: fixture.runId, synthetic: false, status: 'succeeded', outputArtifact,
	});
}

function setup(name, state, extra) {
	const fixture = makeFixture(name);
	fixture.runtime.initialize({ runId: fixture.runId, goal: 'failed pinned run' });
	recordSucceeded(fixture);
	moveRun(fixture, state, extra);
	return fixture;
}

function assertDiverged(fn) {
	assert.throws(fn, (error) => error.code === 'STORE_RECONCILIATION_FAILED' && /model operations diverged/.test(error.message));
}

test('@ac AC-01 @case AC-01.1 a FAILED run with an uncommitted succeeded operation reconciles', () => {
	const fixture = setup('failed-reconcile-1', 'FAILED', { lastError: LAST_ERROR });
	try {
		assert.equal(fixture.store.reconcile(fixture.runId).state.state, 'FAILED');
	} finally {
		fixture.close();
	}
});

test('@ac AC-01 @case AC-01.2 the reconciled FAILED state keeps the stored error code', () => {
	const fixture = setup('failed-reconcile-2', 'FAILED', { lastError: LAST_ERROR });
	try {
		assert.equal(fixture.store.reconcile(fixture.runId).state.lastError.code, 'TASK_EXECUTION_FAILED');
	} finally {
		fixture.close();
	}
});

test('@ac AC-02 @case AC-02.1 SPEC_DRAFTING keeps the exact-equality operations check', () => {
	const fixture = setup('failed-reconcile-3', 'SPEC_DRAFTING');
	try {
		assertDiverged(() => fixture.store.reconcile(fixture.runId));
	} finally {
		fixture.close();
	}
});

test('@ac AC-02 @case AC-02.2 ESCALATED keeps the exact-equality operations check', () => {
	const fixture = setup('failed-reconcile-4', 'ESCALATED');
	try {
		assertDiverged(() => fixture.store.reconcile(fixture.runId));
	} finally {
		fixture.close();
	}
});

test('@ac AC-03 @case AC-03.1 a FAILED run naming a committed operation with no row still fails', () => {
	const fixture = setup('failed-reconcile-5', 'FAILED', { lastError: LAST_ERROR, modelOperations: ['codex:missing:0:op'] });
	try {
		assertDiverged(() => fixture.store.reconcile(fixture.runId));
	} finally {
		fixture.close();
	}
});

test('@ac AC-04 @case AC-04.1 status projects the reconciled FAILED run with its stored error', () => {
	const fixture = setup('failed-reconcile-6', 'FAILED', { lastError: LAST_ERROR });
	try {
		const state = fixture.store.reconcile(fixture.runId).state;
		const result = assembleStatusResult({
			rootDir: '/tmp',
			paths: { runId: fixture.runId, runtimeDir: '/tmp/missing-runtime' },
			runtimeStore: {
				getRun() { return state; },
				getMaxRecordedGeneration() { return 0; },
				getGeneration() { return null; },
				listEvents() { return []; },
				listCriticReviews() { return []; },
				getGitCommit() { return null; },
				getPullRequest() { return null; },
				getTaskPlan() { return null; },
				listDiagnostics() { return []; },
				listOptionalRoleExecutions() { return []; },
				getAuthorization() { return null; },
			},
			continuationInputs() {
				return { authorization: null, pendingInterrupt: null, continuationAttempts: 0 };
			},
		});
		assert.equal(result.state, 'FAILED');
		// @case AC-04.2
		assert.equal(result.lastError.metadata.reason, 'PINNED_CHECK_CANDIDATE_FAILED');
		// @case AC-04.3
		assert.equal(result.lastError.metadata.outputTail, OUTPUT_TAIL);
	} finally {
		fixture.close();
	}
});
