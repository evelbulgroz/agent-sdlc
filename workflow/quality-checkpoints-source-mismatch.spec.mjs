import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, H } from '../host/evidence-port-fixture.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { executeCheckpointObligations } from './quality-checkpoints.ts';

test('@ac AC-04 @case AC-04.1 checkpoint feedback includes the bound expected and observed source', async () => {
	await fixture(async (f) => {
		const qualityPlan = f.context.authorization.qualityPlan;
		const auth = createDefaultAuthorizationEnvelope({
			runId: f.request.binding.runId, approvedSpecHash: H, repositoryId: 'fixture/repo',
			rootDir: f.root,
			baseCommitSha: f.request.binding.baseCommitSha, allowedPackages: ['src'], allowedPathPrefixes: ['src'], qualityPlan,
		});
		const plan = { schemaVersion: '2.0.0', ...qualityPlan };
		const snapshot = { runId: auth.runId, approvedSpecHash: H, approvedPlanPolicyHash: auth.approvedPlanPolicyHash };
		const runtime = {
			rootDir: f.root, now: () => new Date(), evidenceSpawn: f.spawn,
			runtimeStore: {
				getAuthorization: () => auth, getTaskPlan: () => plan, transaction: callback => callback(),
				quality: {
					getBudget: () => ({ counters: { executionDurationMs: 0 } }),
					reserveBudget() {}, reserveInvocation: record => f.store.reserve(record),
					startInvocation: record => f.store.started(record),
					chargeBudget() {}, completeInvocation: record => f.store.complete(record),
				},
			},
		};
		const sourceMismatch = {
			code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
			mismatches: [{ file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
				candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
				omittedCandidates: 0 }],
		};
		const reportBytes = Buffer.from('<testsuite><testcase file="src/other.spec.ts" name="@ac AC-01 @case AC-01.1"/></testsuite>');
		f.behavior.run = async () => ({ exitCode: 0, reportBytes, cases: [],
			failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch });
		await assert.rejects(executeCheckpointObligations({
			runtime, snapshot, plan, binding: f.request.binding, worktreeDir: f.root,
			registryId: 'worktree-1', obligations: f.request.obligations, observeSource: f.context.observeSource,
		}), error => {
			assert.equal(error.code, 'TASK_EXECUTION_FAILED');
			assert.equal(error.metadata.failureReason, 'REPORT_SOURCE_MISMATCH');
			assert.deepEqual(error.metadata.sourceMismatch, sourceMismatch);
			assert.equal(error.metadata.candidateTreeSha, f.request.binding.treeSha);
			assert.match(error.message, /obligation-1.*src\/check\.spec\.ts.*src\/other\.spec\.ts/);
			return true;
		});
	});
});
