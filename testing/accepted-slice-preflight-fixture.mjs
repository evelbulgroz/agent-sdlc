import path from 'node:path';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { canonicalJson, sha256 } from '../policy/contracts.ts';
import { adapterBindingHash, qualityPolicyHash } from '../policy/contracts/quality-schema.ts';
import { CANDIDATE_MAX_BYTES as CB, CANDIDATE_MAX_LINES as CL, PACKET_MAX_BYTES as PB, PACKET_MAX_LINES as PL } from '../policy/review-input-budget.ts';
import { commandRegistrationFixture } from './command-registration-fixture.ts';
import { initializeCandidateFixture } from './candidate-verification-fixture.ts';
import { createMockExecCli } from './test-support.mjs';

export const JSCPD_STDOUT = '[jscpd] clone src/create.ts:1-8\n';

const POLICY = {
	schemaVersion: '1.0.0', policyId: 'checkpoint-evidence-v1', additionalCandidateReviews: 0, followUpDispatches: 0,
	testRetryPolicy: 'clean-success',
	retrieval: { maxPacketBytes: PB, maxPacketLines: PL, maxTotalBytesPerCandidate: CB, maxTotalLinesPerCandidate: CL },
	execution: { maxInvocations: 16, maxTotalDurationMs: 10_000 },
	review: { maxLogicalDispatches: 16, maxPhysicalCalls: 16, maxInputTokens: 16_000, maxOutputTokens: 16_000 },
};

function task(taskId, sliceId, dependsOn, index, authored, criterion = 'AC-01') {
	return {
		taskId, title: taskId, targetPackage: 'services/billing', pathPrefixes: ['services/billing'],
		dependsOn, integrationOrder: index, sliceId, authoredPaths: [authored],
		generatedOutputs: [], deliveryLayers: ['application'], dependencyMutations: [],
		shadowPaths: { unhappy: 'error', timeout: 'timeout', empty: 'empty', boundary: 'edge' },
		verificationCommand: ['pnpm', 'run', 'test:unit'], generatorCommand: null, acceptanceCriteria: [criterion],
	};
}

const OWNER_PLAN = {
	slices: ['early', 'late', 'side'].map((sliceId, index) => ({
		sliceId, kind: 'vertical', goal: sliceId, acceptanceCriteria: [`AC-0${index + 1}`], dependsOn: sliceId === 'late' ? ['early'] : [],
	})),
	tasks: [
		task('early-task', 'early', [], 0, 'services/billing/src/create.ts', 'AC-01'),
		task('late-task', 'late', ['early-task'], 1, 'services/billing/src/summary.ts', 'AC-02'),
		task('bystander-task', 'side', [], 2, 'services/billing/src/other.ts', 'AC-03'),
	],
};

// Persists a VERIFYING_PREFLIGHT snapshot bound to a slice closure; `persist` writes the snapshot row.
export function acceptedSliceSetup(fixture, persist, {
	kind = 'slice', closureStatus = 'accepted', bindingMatches = true,
	allowedPathPrefixes = ['services/billing'], ownerPlan = false,
} = {}) {
	const approvedSpecHash = 'a'.repeat(64);
	const worktree = path.join(fixture.runtimeDir, 'worktree');
	const { baseCommitSha, targetTreeSha } = initializeCandidateFixture(worktree);
	const initial = fixture.runtime.initialize({ runId: fixture.runId, goal: 'Accepted slice quality failure' });
	const snapshot = {
		...initial, state: 'VERIFYING_PREFLIGHT', approvedSpecHash, worktreePath: worktree,
		integrationWorktreePath: worktree, targetTreeSha, activeGeneration: 0,
	};
	persist(fixture, snapshot);
	const auth = createDefaultAuthorizationEnvelope({
		runId: fixture.runId, approvedSpecHash, baseCommitSha,
		allowedPackages: ['services/billing'], allowedPathPrefixes,
	});
	fixture.store.saveAuthorization(auth);
	const adapter = commandRegistrationFixture({ adapterId: 'unit-adapter', limits: { timeoutMs: 5_000, maxReportBytes: 20_000, maxArtifactBytes: 10_000, maxArtifacts: 4 } });
	const taskPlanHash = 'd'.repeat(64);
	const ownerId = ownerPlan ? 'late' : 'slice-one';
	const binding = {
		runId: fixture.runId, approvedSpecHash, taskPlanHash, qualityPolicyHash: qualityPolicyHash(POLICY),
		checkpointId: 'slice-accepted', checkpointKind: kind, ownerId: kind === 'final' ? null : ownerId,
		candidateRevision: 0, baseCommitSha, treeSha: targetTreeSha, revisionSetHash: '1'.repeat(64), preparationHash: '2'.repeat(64),
	};
	const plan = ownerPlan ? OWNER_PLAN : {
		slices: [{ sliceId: 'slice-one', kind: 'vertical', goal: 'Feature', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
		tasks: [task('task-one', 'slice-one', [], 0, 'services/billing/src/main.ts')],
	};
	fixture.store.saveTaskPlan({
		schemaVersion: '2.0.0', runId: fixture.runId, planPolicyHash: 'a'.repeat(64), baseCommitSha, ...plan,
		integrationOrder: plan.tasks.map((entry) => entry.taskId), isParallel: false, createdAt: new Date().toISOString(),
		qualityPolicy: POLICY, qualityPolicyHash: qualityPolicyHash(POLICY), adapterBindings: [adapter],
		evidenceObligations: plan.tasks.map((entry, index) => ({
			obligationId: `obligation-${index}`, criterionId: entry.acceptanceCriteria[0], caseId: `${entry.acceptanceCriteria[0]}.1`,
			owner: { kind: 'task', id: entry.taskId },
			observableOutcome: 'A visible result is shown.', setupAction: 'Open the screen.', expectedResult: 'The result appears.',
			layer: 'unit', requiredCapabilities: [], implementationPaths: entry.authoredPaths,
			testCases: [{ file: 'services/billing/src/main.spec.ts', caseKey: `case-${index}` }],
			adapterBindingHash: adapterBindingHash(adapter), profileId: 'unit',
		})),
	});
	const quality = fixture.store.quality;
	quality.listClosures = () => [{ binding, registryId: 'slice-accepted', selectedRevisions: [], status: closureStatus, receiptHashes: ['4'.repeat(64)] }];
	quality.getTaskRevision = () => null;
	quality.getCurrentTaskRevision = () => ({ executionRevision: 0 });
	quality.getCorrection = () => null;
	quality.hasIncompleteCorrection = () => false;
	quality.getWorktree = () => ({ registryId: 'slice-accepted', kind, ownerId: binding.ownerId, relativePath: '.', bindingHash: sha256(binding) });
	const bound = {
		...snapshot, approvedPlanPolicyHash: auth.approvedPlanPolicyHash, taskPlanHash, taskPlanFrozen: true,
		qualityPolicy: POLICY, qualityCheckpointId: 'slice-accepted', qualityCheckpointKind: kind,
		qualityCheckpointSliceId: kind === 'final' ? undefined : ownerId, qualityCheckpointTreeSha: targetTreeSha,
		qualityCheckpointBindingHash: bindingMatches ? sha256(binding) : 'e'.repeat(64),
	};
	persist(fixture, bound);
	return bound;
}

export function failingExec(stdout) {
	const inner = createMockExecCli({ preflightStatus: 'FAIL' });
	return (cmd, args, opts) => {
		try {
			return inner(cmd, args, opts);
		} catch (error) {
			if (stdout) error.stdout = stdout;
			throw error;
		}
	};
}

export function persistSnapshot(fixture, snapshot) {
	fixture.store.database
		.prepare('UPDATE runs SET state = ?, state_json = ?, state_hash = ? WHERE run_id = ?')
		.run(snapshot.state, canonicalJson(snapshot), sha256(snapshot), fixture.runId);
}
