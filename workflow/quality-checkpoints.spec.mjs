import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fixture, H } from '../host/evidence-port-fixture.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { executeCheckpointObligations, qualityTaskBinding } from './quality-checkpoints.ts';

async function failedCheckpoint(message) {
	await fixture(async (f) => {
		const qualityPlan = f.context.authorization.qualityPlan;
		const auth = createDefaultAuthorizationEnvelope({
			runId: f.request.binding.runId, approvedSpecHash: H, repositoryId: 'fixture/repo',
			rootDir: f.root,
			baseCommitSha: f.request.binding.baseCommitSha, allowedPackages: ['src'],
			allowedPathPrefixes: ['src'], qualityPlan,
		});
		const plan = { schemaVersion: '2.0.0', ...qualityPlan };
		const snapshot = { runId: auth.runId, approvedSpecHash: H, approvedPlanPolicyHash: auth.approvedPlanPolicyHash };
		const runtime = {
			rootDir: f.root, now: () => new Date(),
			evidenceSpawn: f.spawn,
			runtimeStore: {
				getAuthorization: () => auth, getTaskPlan: () => plan,
				transaction: callback => callback(),
				quality: {
					getBudget: () => ({ counters: { executionDurationMs: 0 } }),
					reserveBudget() {}, reserveInvocation: record => f.store.reserve(record),
					startInvocation: record => f.store.started(record),
					chargeBudget() {}, completeInvocation: record => f.store.complete(record),
				},
			},
		};
		f.behavior.run = async () => ({
			exitCode: 1, reportBytes: f.reportBytes,
			cases: [{ identity: 'AC-01.1', outcome: 'failed', message, attempts: 1 }],
		});
		try {
			await assert.rejects(executeCheckpointObligations({
				runtime, snapshot, plan, binding: f.request.binding, worktreeDir: f.root,
				registryId: 'worktree-1', obligations: f.request.obligations,
				observeSource: f.context.observeSource,
			}), error => {
				assert.equal(error.code, 'TASK_EXECUTION_FAILED');
				assert.equal(error.metadata.failureReason, 'evidence-cases-failed');
				assert.equal(error.metadata.caseMessage, message.slice(0, 500));
				assert.ok(error.message.includes(message.slice(0, 500)));
				return true;
			});
		} finally {
			fs.rmSync(path.join(liveRunRoot(f.root), auth.runId), { recursive: true, force: true });
		}
	});
}

test('@ac AC-02 @case AC-02.1 checkpoint error includes the locator message', async () => {
	await failedCheckpoint('Timed out waiting for locator a[href="/app/sessions/22222222-2222-2222-2222-222222222222"]');
});

test('@ac AC-02 @case AC-02.2 checkpoint truncates the message without changing the failure reason', async () => {
	await failedCheckpoint('m'.repeat(600));
});

test('@ac AC-03 @case AC-03.1 a changed task tree changes the checkpoint binding and operation id', () => {
	const snapshot = { runId: 'fixture', approvedSpecHash: H, taskPlanHash: H };
	const plan = { schemaVersion: '2.0.0', qualityPolicy: {}, qualityPolicyHash: H, baseCommitSha: 'a'.repeat(40) };
	const task = { taskId: 'task-1', parentTreeSha: plan.baseCommitSha, patchHash: H };
	const first = qualityTaskBinding(snapshot, plan, { ...task, targetTreeSha: 'b'.repeat(40) }, H);
	const second = qualityTaskBinding(snapshot, plan, { ...task, targetTreeSha: 'c'.repeat(40) }, H);
	assert.notEqual(first.treeSha, second.treeSha);
	assert.notEqual(first.checkpointId, second.checkpointId);
	assert.notEqual(sha256(first), sha256(second));
	assert.notEqual(sha256({ binding: first, group: [] }).slice(0, 48), sha256({ binding: second, group: [] }).slice(0, 48));
});
