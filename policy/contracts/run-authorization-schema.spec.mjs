import assert from 'node:assert/strict';
import test from 'node:test';
import { validateRunAuthorization } from './run-authorization-schema.ts';
import { adapterBindingHash } from './quality-schema.ts';
import { commandRegistrationFixture } from '../../testing/command-registration-fixture.ts';
import { CANDIDATE_MAX_BYTES, CANDIDATE_MAX_LINES, PACKET_MAX_BYTES, PACKET_MAX_LINES } from '../review-input-budget.ts';

function legacyAuthorization() {
	return {
		schemaVersion: '1.0.0',
		runId: '2026-09-04-auth-test',
		approvedSpecHash: 'a'.repeat(64),
		approvedPlanPolicyHash: 'b'.repeat(64),
		repositoryId: 'agent-sdlc',
		baseCommitSha: 'c'.repeat(40),
		allowedPackages: ['services/billing'],
		allowedPathPrefixes: ['services/billing/src/'],
		allowedOperations: {
			editIsolatedWorktree: true,
			runAllowlistedCommands: true,
			createDetachedWorktree: true,
			createBranch: false,
			createLocalCommits: false,
			push: false,
		},
		maxSemanticRepairs: 2,
		modelUsageProfile: 'agent-sdlc-default',
		expiresAt: new Date(Date.now() + 86400000).toISOString(),
		approvedAt: new Date().toISOString(),
		approvalMethod: 'cli_prompt',
	};
}

test('run authorization contracts validate permissions, path boundaries, and immutability', () => {
	const validAuth = legacyAuthorization();
	const parsed = validateRunAuthorization(validAuth);
	assert.equal(parsed.runId, '2026-09-04-auth-test');
	assert.equal(parsed.maxSemanticRepairs, 2);
	assert.equal(parsed.allowedOperations.createBranch, false);
	assert.equal(Object.hasOwn(parsed, 'qualityPlan'), false);

	const qualityPolicy = {
		schemaVersion: '1.0.0',
		policyId: 'checkpoint-evidence-v1',
		additionalCandidateReviews: 0,
		followUpDispatches: 0,
		testRetryPolicy: 'clean-success',
		retrieval: {
			maxPacketBytes: PACKET_MAX_BYTES,
			maxPacketLines: PACKET_MAX_LINES,
			maxTotalBytesPerCandidate: CANDIDATE_MAX_BYTES,
			maxTotalLinesPerCandidate: CANDIDATE_MAX_LINES,
		},
		execution: { maxInvocations: 2, maxTotalDurationMs: 10_000 },
		review: { maxLogicalDispatches: 1, maxPhysicalCalls: 1, maxInputTokens: 100, maxOutputTokens: 100 },
	};
	const adapter = commandRegistrationFixture({ adapterId: 'unit-adapter', limits: { timeoutMs: 5_000, maxReportBytes: 10_000, maxArtifactBytes: 10_000, maxArtifacts: 2 } });
	const qualityPlan = {
		qualityPolicy,
		adapterBindings: [adapter],
		evidenceObligations: [{
			obligationId: 'obligation-one',
			criterionId: 'AC-01',
			caseId: 'AC-01.1',
			owner: { kind: 'task', id: 'billing-task' },
			observableOutcome: 'A visible result.',
			setupAction: 'Open the screen.',
			expectedResult: 'The result appears.',
			layer: 'unit',
			requiredCapabilities: [],
			implementationPaths: ['src/main.ts'],
			testCases: [{ file: 'src/main.spec.ts', caseKey: 'main-case' }],
			adapterBindingHash: adapterBindingHash(adapter),
			profileId: 'unit',
		}],
	};
	const authorizedQuality = validateRunAuthorization({ ...validAuth, qualityPlan });
	assert.equal(authorizedQuality.qualityPlan?.evidenceObligations[0].criterionId, 'AC-01');
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, qualityPlan: { ...qualityPlan, unexpected: true } }),
	);

	// Slice 3 allows authorized local git operations with coupling rules
	const authorizedBranchOnly = validateRunAuthorization({
		...validAuth,
		allowedOperations: { ...validAuth.allowedOperations, createBranch: true },
	});
	assert.equal(authorizedBranchOnly.allowedOperations.createBranch, true);
	assert.equal(authorizedBranchOnly.targetBranch, `agent-sdlc/${validAuth.runId}`);

	const authorizedBoth = validateRunAuthorization({
		...validAuth,
		allowedOperations: {
			...validAuth.allowedOperations,
			createBranch: true,
			createLocalCommits: true,
		},
		targetBranch: 'feature/test-branch',
	});
	assert.equal(authorizedBoth.allowedOperations.createLocalCommits, true);
	assert.equal(authorizedBoth.targetBranch, 'feature/test-branch');

	// createLocalCommits without createBranch must throw
	assert.throws(
		() =>
			validateRunAuthorization({
				...validAuth,
				allowedOperations: { ...validAuth.allowedOperations, createLocalCommits: true },
			}),
		/createLocalCommits requires createBranch: true/,
	);

	// targetBranch without createBranch must throw
	assert.throws(
		() =>
			validateRunAuthorization({
				...validAuth,
				targetBranch: 'feature/bad',
			}),
		/targetBranch requires allowedOperations.createBranch: true/,
	);

	// Invalid targetBranch must throw
	assert.throws(
		() =>
			validateRunAuthorization({
				...validAuth,
				allowedOperations: { ...validAuth.allowedOperations, createBranch: true },
				targetBranch: '../escaping',
			}),
		/not a valid branch name/,
	);

	// Remote operations merge and deploy remain strictly forbidden
	for (const remoteOp of ['merge', 'deploy']) {
		assert.throws(
			() =>
				validateRunAuthorization({
					...validAuth,
					allowedOperations: { ...validAuth.allowedOperations, [remoteOp]: true },
				}),
			/is forbidden/,
		);
	}

	// push requires createLocalCommits
	assert.throws(
		() =>
			validateRunAuthorization({
				...validAuth,
				allowedOperations: {
					...validAuth.allowedOperations,
					createBranch: true,
					push: true,
				},
			}),
		/push requires createLocalCommits: true/,
	);

	// openPullRequest requires push
	assert.throws(
		() =>
			validateRunAuthorization({
				...validAuth,
				allowedOperations: {
					...validAuth.allowedOperations,
					createBranch: true,
					createLocalCommits: true,
					openPullRequest: true,
				},
			}),
		/openPullRequest requires push: true/,
	);

	// authorized push and openPullRequest when prerequisites are met
	const authorizedPr = validateRunAuthorization({
		...validAuth,
		allowedOperations: {
			...validAuth.allowedOperations,
			createBranch: true,
			createLocalCommits: true,
			push: true,
			openPullRequest: true,
		},
	});
	assert.equal(authorizedPr.allowedOperations.push, true);
	assert.equal(authorizedPr.allowedOperations.openPullRequest, true);

	// Invalid commit SHA
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, baseCommitSha: 'short-sha' }),
		/40-character hex commit SHA/,
	);

	// Invalid maxSemanticRepairs (> 2)
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, maxSemanticRepairs: 3 }),
		/between 0 and 2/,
	);

	// Empty allowed packages or path prefixes
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, allowedPackages: [] }),
		/must be an array with at most/,
	);
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, allowedPathPrefixes: [] }),
		/must be an array with at most/,
	);

	// Unsupported schema version
	assert.throws(
		() => validateRunAuthorization({ ...validAuth, schemaVersion: '3.0.0' }),
		/Unsupported runAuthorization schemaVersion/,
	);
});

test('implementation approval binds an exact route, cost, credential mode, and closed canonical scope', () => {
	const legacy = legacyAuthorization();
	const fields = {
		schemaVersion: '2.0.0', implementationRouteId: 'approved-route', implementationTransport: 'api-call',
		implementationCostCeilingMicrousd: 25_000, implementationCredentialMode: 'dedicated-api-key',
		implementationDataScope: {
			readablePaths: ['src/a.ts', 'src/b.ts'],
			artifacts: [{ kind: 'approved-spec', digest: 'd'.repeat(64) }],
			checks: [{ checkId: 'unit', maxOutputBytes: 512 }],
		},
	};
	const pin = { ...legacy, ...fields };
	const parsed = validateRunAuthorization(pin);
	assert.deepEqual(parsed.implementationDataScope, fields.implementationDataScope);
	assert.equal(parsed.implementationCostCeilingMicrousd, 25_000);
	assert.throws(() => parsed.implementationDataScope.checks[0].maxOutputBytes++, TypeError);
	assert.throws(() => validateRunAuthorization({ ...pin, schemaVersion: '1.0.0' }), /Legacy.*route fields/);
	assert.equal(validateRunAuthorization({ ...legacy, schemaVersion: '2.0.0', implementationRouteId: null }).implementationRouteId, null);
	assert.equal(validateRunAuthorization({ ...pin, implementationDataScope: { readablePaths: [], artifacts: [], checks: [] } })
		.implementationDataScope.readablePaths.length, 0);

	for (const change of [
		{ implementationRouteId: null }, { implementationRouteId: '' }, { implementationRouteId: undefined },
		{ implementationCostCeilingMicrousd: 0 }, { implementationCostCeilingMicrousd: Number.MAX_SAFE_INTEGER + 1 },
		{ implementationCredentialMode: 'vendor-session' }, { implementationTransport: 'auto' }, { implementationDataScope: null },
		...['/src/a.ts', '../secret', 'src/../secret', 'src\\a.ts', 'src/*', 'src//a.ts', '.git/config'].map(
			value => ({ implementationDataScope: { ...fields.implementationDataScope, readablePaths: [value] } })),
		{ implementationDataScope: { ...fields.implementationDataScope, readablePaths: ['src/a.ts', 'src/a.ts'] } },
		{ implementationDataScope: { ...fields.implementationDataScope, readablePaths: ['src/b.ts', 'src/a.ts'] } },
		{ implementationDataScope: { ...fields.implementationDataScope, checks: [{ checkId: 'unit', maxOutputBytes: 0 }] } },
		{ implementationDataScope: { ...fields.implementationDataScope, artifacts: [{ kind: 'approved-spec', digest: 'short' }] } },
		{ implementationDataScope: { ...fields.implementationDataScope, env: {} } },
	]) {
		assert.throws(() => validateRunAuthorization({ ...pin, ...change }), /Invalid route selection or data scope/);
	}
});
