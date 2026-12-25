import assert from 'node:assert/strict';
import test from 'node:test';
import { EVENT_TYPES, STORE_SCHEMA_VERSION, validateRuntimeState } from './runtime-vocabulary.ts';
import { CANDIDATE_MAX_BYTES, CANDIDATE_MAX_LINES, PACKET_MAX_BYTES, PACKET_MAX_LINES } from '../review-input-budget.ts';

test('runtime state with closed keys for Slice 4 validates strictly', () => {
	// Test runtime state with closed keys for Slice 4
	const validRuntimeState = {
		schemaVersion: '1.0.0',
		runId: '2026-09-07-state-test',
		threadId: 'thread-1',
		runtimeRevision: 1,
		state: 'PLANNING_TASKS',
		goalArtifact: 'a'.repeat(64),
		draftArtifact: 'b'.repeat(64),
		draftHash: 'c'.repeat(64),
		completeness: { complete: true, missingFields: [], ambiguousFields: [] },
		pendingInterruptId: null,
		approvedSpecHash: 'd'.repeat(64),
		modelOperations: [],
		blockedReason: null,
		lastError: null,
		workflowHash: 'e'.repeat(64),
		roleHash: 'f'.repeat(64),
		promptPolicyHash: '1'.repeat(64),
		capabilitySetHash: '2'.repeat(64),
		evaluatorSetHash: '3'.repeat(64),
		completenessHash: null,
		activeModelOperationId: null,
		activeProposalArtifact: null,
		interviewRound: 0,
		activeGeneration: null,
		worktreePath: null,
		semanticRepairsCount: 0,
		approvedPlanPolicyHash: '4'.repeat(64),
		preflightBindingArtifact: null,
		targetTreeSha: null,
		authorVendor: null,
		taskPlanHash: '5'.repeat(64),
		integrationWorktreePath: 'tools/.agent-sdlc/2026-09-07-state-test/worktrees/integration',
		activeTaskId: 'billing-task',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
	const parsedState = validateRuntimeState(validRuntimeState);
	assert.equal(parsedState.taskPlanHash, '5'.repeat(64));
	assert.equal(parsedState.activeTaskId, 'billing-task');
	assert.equal(Object.hasOwn(parsedState, 'executor'), false);
	assert.equal(Object.hasOwn(parsedState, 'repairAccountingVersion'), false);
	assert.equal(validateRuntimeState({ ...validRuntimeState, repairAccountingVersion: '1.0.0' }).repairAccountingVersion, '1.0.0');
	for (const repairAccountingVersion of [null, '', '2.0.0']) {
		assert.throws(() => validateRuntimeState({ ...validRuntimeState, repairAccountingVersion }),
			{ code: 'INVALID_CONTRACT', message: /Unsupported repair accounting version/ });
	}
});

test('@ac AC-03 @case AC-03.1 @case AC-03.2 stored executor must be minimal or omitted', () => {
	const validRuntimeState = {
		schemaVersion: '1.0.0',
		runId: '2026-09-07-state-test',
		threadId: 'thread-1',
		runtimeRevision: 1,
		state: 'PLANNING_TASKS',
		goalArtifact: 'a'.repeat(64),
		draftArtifact: 'b'.repeat(64),
		draftHash: 'c'.repeat(64),
		completeness: { complete: true, missingFields: [], ambiguousFields: [] },
		pendingInterruptId: null,
		approvedSpecHash: 'd'.repeat(64),
		modelOperations: [],
		blockedReason: null,
		lastError: null,
		workflowHash: 'e'.repeat(64),
		roleHash: 'f'.repeat(64),
		promptPolicyHash: '1'.repeat(64),
		capabilitySetHash: '2'.repeat(64),
		evaluatorSetHash: '3'.repeat(64),
		completenessHash: null,
		activeModelOperationId: null,
		activeProposalArtifact: null,
		interviewRound: 0,
		activeGeneration: null,
		worktreePath: null,
		semanticRepairsCount: 0,
		approvedPlanPolicyHash: '4'.repeat(64),
		preflightBindingArtifact: null,
		targetTreeSha: null,
		authorVendor: null,
		taskPlanHash: '5'.repeat(64),
		integrationWorktreePath: 'tools/.agent-sdlc/2026-09-07-state-test/worktrees/integration',
		activeTaskId: 'billing-task',
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	};
	const minimal = validateRuntimeState({ ...validRuntimeState, executor: 'minimal' });
	assert.equal(minimal.executor, 'minimal');
	assert.throws(
		() => validateRuntimeState({ ...validRuntimeState, executor: 'controlled' }),
		(error) => error.code === 'INVALID_CONTRACT' && /must be minimal/.test(error.message),
	);
	const omitted = validateRuntimeState(validRuntimeState);
	assert.equal(Object.hasOwn(omitted, 'executor'), false);
	assert.throws(
		() => validateRuntimeState({ ...validRuntimeState, executor: 'sideways' }),
		(error) => error.code === 'INVALID_CONTRACT',
	);
	assert.throws(
		() => validateRuntimeState({ ...validRuntimeState, executor: null }),
		(error) => error.code === 'INVALID_CONTRACT',
	);
});

test('EVENT_TYPES contains FALSE_ECONOMY_DETECTED', () => {
	assert.ok(EVENT_TYPES.includes('FALSE_ECONOMY_DETECTED'));
});

test('STORE_SCHEMA_VERSION is 17 and EVENT_TYPES includes friction events', () => {
	assert.equal(STORE_SCHEMA_VERSION, 18);
	assert.ok(EVENT_TYPES.includes('PROMPT_FRICTION_DETECTED'));
	assert.ok(EVENT_TYPES.includes('PROMPT_FRICTION_ANALYZED'));
});

test('runtime state accepts an optional frozen preparationSelectionHash and rejects malformed values', () => {
	const now = new Date().toISOString();
	const state = {
		schemaVersion: '1.0.0', runId: '2026-11-01-prep-state', threadId: 'thread-1', runtimeRevision: 1,
		state: 'EVALUATING_POLICY', goalArtifact: 'a'.repeat(64), draftArtifact: 'b'.repeat(64), draftHash: 'c'.repeat(64),
		completeness: { complete: true, missingFields: [], ambiguousFields: [] }, pendingInterruptId: null,
		approvedSpecHash: 'd'.repeat(64), modelOperations: [], blockedReason: null, lastError: null,
		workflowHash: 'e'.repeat(64), roleHash: 'f'.repeat(64), promptPolicyHash: '1'.repeat(64),
		capabilitySetHash: '2'.repeat(64), evaluatorSetHash: '3'.repeat(64), completenessHash: null,
		activeModelOperationId: null, activeProposalArtifact: null, interviewRound: 0,
		taskPlanHash: '5'.repeat(64), createdAt: now, updatedAt: now,
	};
	assert.equal(Object.hasOwn(validateRuntimeState(state), 'preparationSelectionHash'), false);
	assert.equal(validateRuntimeState({ ...state, preparationSelectionHash: '6'.repeat(64) }).preparationSelectionHash, '6'.repeat(64));
	assert.throws(
		() => validateRuntimeState({ ...state, preparationSelectionHash: 'not-a-hash' }),
		(error) => error.code === 'INVALID_CONTRACT',
	);
});

test('runtime state accepts only complete new-policy checkpoint identity', () => {
	const now = new Date().toISOString();
	const state = {
		schemaVersion: '1.0.0', runId: '2026-11-01-quality-state', threadId: 'thread-1', runtimeRevision: 1,
		state: 'REVIEWING_QA', goalArtifact: 'a'.repeat(64), draftArtifact: 'b'.repeat(64), draftHash: 'c'.repeat(64),
		completeness: { complete: true, missingFields: [], ambiguousFields: [] }, pendingInterruptId: null,
		approvedSpecHash: 'd'.repeat(64), modelOperations: [], blockedReason: null, lastError: null,
		workflowHash: 'e'.repeat(64), roleHash: 'f'.repeat(64), promptPolicyHash: '1'.repeat(64),
		capabilitySetHash: '2'.repeat(64), evaluatorSetHash: '3'.repeat(64), completenessHash: null,
		activeModelOperationId: null, activeProposalArtifact: null, interviewRound: 0,
		taskPlanHash: '5'.repeat(64), createdAt: now, updatedAt: now,
	};
	const policy = {
		schemaVersion: '1.0.0',
		policyId: 'checkpoint-evidence-v1',
		additionalCandidateReviews: 1,
		followUpDispatches: 1,
		testRetryPolicy: 'clean-success',
		retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES, maxTotalBytesPerCandidate: CANDIDATE_MAX_BYTES, maxTotalLinesPerCandidate: CANDIDATE_MAX_LINES },
		execution: { maxInvocations: 10, maxTotalDurationMs: 1000 },
		review: { maxLogicalDispatches: 4, maxPhysicalCalls: 10, maxInputTokens: 1000, maxOutputTokens: 1000 },
	};
	assert.equal(Object.hasOwn(validateRuntimeState(state), 'qualityPolicy'), false);
	assert.throws(
		() => validateRuntimeState({ ...state, qualityCheckpointId: 'checkpoint-1' }),
		(error) => error.code === 'INVALID_CONTRACT',
	);
	const checkpoint = validateRuntimeState({
		...state,
		qualityPolicy: policy,
		qualityCheckpointId: 'checkpoint-1',
		qualityCheckpointKind: 'slice',
		qualityCheckpointSliceId: 'slice-1',
		qualityCheckpointTreeSha: '6'.repeat(40),
		qualityCheckpointBindingHash: '7'.repeat(64),
	});
	assert.equal(checkpoint.qualityCheckpointKind, 'slice');
	assert.throws(() => validateRuntimeState({
		...state,
		qualityPolicy: { ...policy, policyId: 'unknown-policy' },
	}));
});
