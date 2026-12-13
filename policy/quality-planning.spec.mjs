import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { attachApprovedQualityPlan } from './quality-planning.ts';
import { adapterBindingHash, qualityPolicyHash } from './contracts/quality-schema.ts';
import { hashTaskPlanProjection, projectTaskPlan, validateTaskPlan } from './contracts/dag-schema.ts';
import { sha256 } from './contracts/primitives.ts';
import { commandRegistrationFixture } from '../testing/command-registration-fixture.ts';
import { CANDIDATE_MAX_BYTES, CANDIDATE_MAX_LINES, PACKET_MAX_BYTES, PACKET_MAX_LINES } from './review-input-budget.ts';

const hash = (letter = 'a') => letter.repeat(64);
const tree = (letter = 'b') => letter.repeat(40);
const criteria = [
	'AC-01: The result is visible. Given an opened screen. Then the result appears. Cases: AC-01.1: First case; AC-01.2: Second case.',
];

function legacyPlan() {
	return {
		schemaVersion: '1.0.0',
		runId: '2026-11-01-quality-plan',
		planPolicyHash: hash('c'),
		baseCommitSha: tree(),
		slices: [{
			sliceId: 'slice-one',
			kind: 'vertical',
			goal: 'Implement result visibility.',
			acceptanceCriteria: ['AC-01'],
			dependsOn: [],
		}],
		tasks: [{
			taskId: 'task-one',
			title: 'Implement visible result',
			targetPackage: 'packages/example',
			pathPrefixes: ['src'],
			dependsOn: [],
			status: 'pending',
			integrationOrder: 0,
			worktreeSubdir: 'worktrees/task-one',
			baseCommitSha: tree(),
			parentTreeSha: null,
			parentCommitSha: null,
			targetTreeSha: null,
			patchHash: null,
			failurePacketArtifact: null,
			repairCount: 0,
			sliceId: 'slice-one',
			authoredPaths: ['src/main.ts', 'src/main.spec.ts'],
			generatedOutputs: [],
			deliveryLayers: ['application'],
			dependencyMutations: [],
			shadowPaths: { unhappy: 'error', timeout: 'timeout', empty: 'empty', boundary: 'edge' },
			verificationCommand: ['pnpm', 'run', 'test:unit'],
			generatorCommand: null,
			acceptanceCriteria: ['AC-01'],
		}],
		integrationOrder: ['task-one'],
		isParallel: false,
		createdAt: '2026-11-01T22:00:00.000Z',
	};
}

function approvedQuality(overrides = {}) {
	const policy = {
		schemaVersion: '1.0.0',
		policyId: 'checkpoint-evidence-v1',
		additionalCandidateReviews: 0,
		followUpDispatches: 0,
		testRetryPolicy: 'clean-success',
		retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES, maxTotalBytesPerCandidate: CANDIDATE_MAX_BYTES, maxTotalLinesPerCandidate: CANDIDATE_MAX_LINES },
		execution: { maxInvocations: 4, maxTotalDurationMs: 20_000 },
		review: { maxLogicalDispatches: 2, maxPhysicalCalls: 2, maxInputTokens: 1_000, maxOutputTokens: 1_000 },
	};
	const adapter = commandRegistrationFixture({ adapterId: 'unit-adapter', limits: { timeoutMs: 5_000, maxReportBytes: 10_000, maxArtifactBytes: 10_000, maxArtifacts: 2 } });
	const bindingHash = adapterBindingHash(adapter);
	const evidenceObligations = ['AC-01.1', 'AC-01.2'].map((caseId, index) => ({
		obligationId: `obligation-${index + 1}`,
		criterionId: 'AC-01',
		caseId,
		owner: { kind: 'task', id: 'task-one' },
		observableOutcome: 'The result is visible.',
		setupAction: 'Open the screen.',
		expectedResult: 'The result appears.',
		layer: 'unit',
		requiredCapabilities: [],
		implementationPaths: ['src/main.ts'],
		testCases: [{ file: 'src/main.spec.ts', caseKey: `case-${index + 1}` }],
		adapterBindingHash: bindingHash,
		profileId: 'unit',
	}));
	return { qualityPolicy: policy, adapterBindings: [adapter], evidenceObligations, ...overrides };
}

test('attachApprovedQualityPlan emits strict v2 wire and hashes immutable quality projection', () => {
	const result = attachApprovedQualityPlan(legacyPlan(), approvedQuality(), criteria);
	assert.equal(result.schemaVersion, '2.0.0');
	assert.equal(result.qualityPolicyHash, qualityPolicyHash(result.qualityPolicy));
	assert.equal(result.tasks[0].status, 'pending');
	const wire = projectTaskPlan(result);
	assert.equal(Object.hasOwn(wire.tasks[0], 'status'), false);
	assert.equal(Object.hasOwn(wire.tasks[0], 'worktreeSubdir'), false);
	assert.equal(Object.hasOwn(wire.tasks[0], 'baseCommitSha'), false);
	assert.equal(hashTaskPlanProjection(result), sha256(wire));
	const changed = { ...wire, evidenceObligations: wire.evidenceObligations.map((item, index) =>
		index === 0 ? { ...item, expectedResult: 'A different result appears.' } : item) };
	assert.notEqual(hashTaskPlanProjection(changed), hashTaskPlanProjection(wire));
});

test('attachApprovedQualityPlan rejects empty, missing, foreign, duplicate and unsupported obligations', () => {
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), null, criteria));
	assert.throws(() => attachApprovedQualityPlan({ ...legacyPlan(), slices: [] }, approvedQuality(), criteria));
	const valid = approvedQuality();
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), {
		...valid, evidenceObligations: valid.evidenceObligations.slice(0, 1),
	}, criteria), /omit|missing/i);
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), {
		...valid,
		evidenceObligations: valid.evidenceObligations.map((item, index) =>
			index === 1 ? { ...item, caseId: 'AC-01.3' } : item),
	}, criteria), /foreign/i);
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), {
		...valid,
		evidenceObligations: [valid.evidenceObligations[0], { ...valid.evidenceObligations[0], obligationId: 'obligation-duplicate' }],
	}, criteria), /duplicate/i);
	const unsupported = approvedQuality();
	unsupported.evidenceObligations = unsupported.evidenceObligations.map((item) => ({
		...item, layer: 'browser', requiredCapabilities: ['native-browser'],
	}));
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), unsupported, criteria), /support|capability/i);
});

test('@ac AC-01 @case AC-01.1 test-only implementation evidence is rejected at the plan gate', () => {
	const quality = approvedQuality();
	quality.evidenceObligations[0].implementationPaths = ['src/main.spec.ts'];
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), quality, criteria), (error) =>
		error.code === 'TASK_PLAN_INVALID' && error.metadata.reason === 'TEST_ONLY_IMPLEMENTATION' &&
		error.metadata.obligationId === 'obligation-1' && error.metadata.criterionId === 'AC-01');
});

test('@ac AC-02 @case AC-02.1 dependent verification task may use an implementation owner in its slice', () => {
	const plan = legacyPlan();
	const implementation = plan.tasks[0];
	implementation.authoredPaths = ['src/main.ts'];
	const verification = { ...implementation, taskId: 'verify-task', title: 'Verify result',
		authoredPaths: ['src/main.spec.ts'], dependsOn: ['task-one'], integrationOrder: 1,
		worktreeSubdir: 'worktrees/verify-task' };
	plan.tasks.push(verification);
	plan.integrationOrder.push('verify-task');
	const quality = approvedQuality();
	quality.evidenceObligations.forEach((item) => { item.owner.id = 'verify-task'; });
	const result = attachApprovedQualityPlan(plan, quality, criteria);
	assert.deepEqual(result.evidenceObligations[0].implementationPaths, ['src/main.ts']);
});

test('@ac AC-02 @case AC-02.3 verification without a dependency on the implementation owner is rejected', () => {
	const plan = legacyPlan();
	const implementation = plan.tasks[0];
	implementation.authoredPaths = ['src/main.ts'];
	plan.tasks.push({ ...implementation, taskId: 'verify-task', title: 'Verify result',
		authoredPaths: ['src/main.spec.ts'], dependsOn: [], integrationOrder: 1,
		worktreeSubdir: 'worktrees/verify-task' });
	plan.integrationOrder.push('verify-task');
	const quality = approvedQuality();
	quality.evidenceObligations.forEach((item) => { item.owner.id = 'verify-task'; });
	assert.throws(() => attachApprovedQualityPlan(plan, quality, criteria), (error) =>
		error.code === 'TASK_PLAN_INVALID' && error.metadata.reason === 'UNORDERED_IMPLEMENTATION_OWNER' &&
		error.metadata.path === 'src/main.ts' && error.metadata.criterionId === 'AC-01');
});

test('@ac AC-01 @case AC-01.2 test-only rejection creates no worktree', () => {
	const quality = approvedQuality();
	quality.evidenceObligations[0].implementationPaths = ['src/ui/Page.spec.tsx'];
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), quality, criteria), (error) =>
		error.code === 'TASK_PLAN_INVALID' && error.metadata.reason === 'TEST_ONLY_IMPLEMENTATION');
	const source = fs.readFileSync(new URL('./quality-planning.ts', import.meta.url), 'utf8');
	assert.equal(source.includes('createDetachedWorktree'), false);
	assert.equal(source.includes('git worktree'), false);
});

test('@ac AC-03 @case AC-03.1 missing implementation owners identify the source path', () => {
	const plan = legacyPlan();
	plan.tasks[0].authoredPaths = ['src/main.spec.ts'];
	assert.throws(() => attachApprovedQualityPlan(plan, approvedQuality(), criteria), (error) =>
		error.code === 'TASK_PLAN_INVALID' && error.metadata.reason === 'MISSING_IMPLEMENTATION_OWNER' &&
		error.metadata.path === 'src/main.ts' && error.metadata.obligationId === 'obligation-1');
});

test('@ac AC-02 @case AC-02.2 the plan gate rejects an implementation path outside the run envelope', () => {
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), approvedQuality(), criteria, {
		allowedPackages: ['packages/example'], allowedPathPrefixes: ['src/main.spec.ts'],
	}), (error) => error.code === 'TASK_PLAN_INVALID' &&
		error.metadata.reason === 'PATH_OUTSIDE_AUTHORIZATION' && error.metadata.path === 'src/main.ts');
});

test('missing implementation paths are reported with structured ownership metadata', () => {
	const quality = approvedQuality();
	quality.evidenceObligations[0].implementationPaths = [];
	assert.throws(() => attachApprovedQualityPlan(legacyPlan(), quality, criteria), (error) =>
		error.code === 'TASK_PLAN_INVALID' && error.metadata.reason === 'MISSING_IMPLEMENTATION_PATH' &&
		error.metadata.path === null && error.metadata.obligationId === 'obligation-1');
});

test('@ac AC-03 @case AC-03.2 documentation-only tasks can own their documentation evidence', () => {
	const plan = legacyPlan();
	plan.tasks[0].deliveryLayers = ['documentation'];
	plan.tasks[0].authoredPaths = ['src/guide.md'];
	const quality = approvedQuality();
	quality.evidenceObligations.forEach((item) => {
		item.implementationPaths = ['src/guide.md'];
		item.testCases[0].file = 'src/guide.md';
	});
	assert.deepEqual(attachApprovedQualityPlan(plan, quality, criteria).evidenceObligations[0].implementationPaths, ['src/guide.md']);
});

test('frozen legacy v2 plans with test-only implementation paths remain readable', () => {
	const frozen = structuredClone(attachApprovedQualityPlan(legacyPlan(), approvedQuality(), criteria));
	frozen.evidenceObligations[0].implementationPaths = ['src/main.spec.ts'];
	assert.deepEqual(validateTaskPlan(projectTaskPlan(frozen)).evidenceObligations[0].implementationPaths, ['src/main.spec.ts']);
});
