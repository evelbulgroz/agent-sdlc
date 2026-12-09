import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makePreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { executeApprovedPreflightRepairEdit } from '../execution/preflight-repair-executor.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { makeFixture } from '../testing/test-support.mjs';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { SdlcWorkflowRuntime } from './graph.ts';
import { createSnapshotGenerationNode } from './nodes/review-qa.ts';
import { applyVerifiedPreflightRepair } from './preflight-repair-apply.ts';
import { consumePreflightRepairDecision } from './preflight-repair-decision.ts';
import { verifyPreflightRepair } from './preflight-repair-verifier.ts';
import { resumePreflightRepair } from './preflight-repair-resume.ts';

async function fixture(t, { pendingOnly = false } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-selection-'));
	const f = makeFixture('preflight-repair-selection', [
		{ action: { kind: 'tool_call', toolName: 'write_file',
			parameters: { path: 'pkg/a.ts', content: 'export const a = 2;\n', acknowledgedShrink: true } } },
		{ action: { kind: 'complete', summary: 'Repaired' } },
	]);
	t.after(() => { f.close(); fs.rmSync(root, { recursive: true, force: true }); });
	const git = (args) => String(execFileSync('git', args, { cwd: root, encoding: 'utf8' })).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(root, '.agents'));
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, '.agents/sdlc-host.json'), JSON.stringify({
		schemaVersion: '1.7.0', profileId: 'fixture', repositoryId: 'fixture', adapter: 'default',
		workspace: { repositoryScopes: ['pkg'] }, verify: { argv: ['pnpm', 'run', 'verify'], coverage: { mode: 'all' } },
	}));
	fs.writeFileSync(path.join(root, '.gitignore'), '.agent-sdlc/\ntools/\nnode_modules/\n');
	fs.writeFileSync(path.join(root, 'pkg/a.ts'), 'export const a = 1;\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	const tree = git(['rev-parse', 'HEAD^{tree}']);
	const specHash = 'b'.repeat(64);
	const planHash = 'c'.repeat(64);
	const runtime = new SdlcWorkflowRuntime({
		runtimeStore: f.store, artifactStore: f.artifacts, registry: f.registry, governor: f.governor,
		rootDir: root, execCli: () => '',
	});
	const initial = runtime.initialize({ runId: f.runId, goal: 'Repair preflight' });
	f.store.saveTaskPlan({
		schemaVersion: '1.0.0', runId: f.runId, planPolicyHash: planHash, baseCommitSha: base, isParallel: false,
		tasks: [{ taskId: 'impl', title: 'Implement', targetPackage: 'pkg', pathPrefixes: ['pkg/a.ts'],
			authoredPaths: ['pkg/a.ts'], deliveryLayers: ['application'], dependsOn: [], status: 'completed',
			integrationOrder: 0, worktreeSubdir: 'worktrees/impl', baseCommitSha: base, parentTreeSha: tree,
			parentCommitSha: base, targetTreeSha: tree, patchHash: crypto.createHash('sha256').digest('hex'),
			repairCount: 0, maxAutonomousRepairs: 2 }],
		integrationOrder: ['impl'], createdAt: new Date().toISOString(),
	});
	const auth = createDefaultAuthorizationEnvelope({
		runId: f.runId, approvedSpecHash: specHash, repositoryId: 'fixture', rootDir: root, baseCommitSha: base,
		allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'],
	});
	f.store.saveAuthorization(auth);
	const failureArtifactHash = f.artifacts.writeJson('failure-packet', { status: 'failed' });
	const diagnostic = { pass: false, paths: ['pkg/a.ts'], testFile: 'pkg/a.spec.ts',
		candidateTreeSha: tree, failedArgv: ['pnpm', 'run', 'verify'] };
	const card = makePreflightRepairCard({ runId: f.runId, runtimeRevision: initial.runtimeRevision + 1,
		candidateTreeSha: tree, failedArgv: diagnostic.failedArgv, diagnostic, failureArtifactHash,
		tasks: f.store.getTaskPlan(f.runId).tasks, allowedPackages: auth.allowedPackages,
		allowedPathPrefixes: auth.allowedPathPrefixes, protectedPaths: [], highRiskPaths: [],
		allowedOperations: auth.allowedOperations, runRemaining: auth.maxSemanticRepairs, taskRemaining: 2 });
	assert.ok(card);
	const blocked = runtime.transition(initial, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'preflight-failure',
		updates: { approvedSpecHash: specHash, taskPlanHash: planHash, taskPlanFrozen: true, targetTreeSha: tree,
			integrationWorktreePath: root, blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', message: 'failed',
				metadata: { preflightRepairCard: card, failurePacketArtifact: failureArtifactHash } } }, payload: {},
	});
	if (pendingOnly) return { root, f, runtime, card, tree, specHash, planHash, blocked };
	const approved = consumePreflightRepairDecision({ runtime, snapshot: blocked,
		response: { action: 'approve-preflight-repair', bindingHash: card.bindingHash } });
	const edit = await executeApprovedPreflightRepairEdit({ runtime, snapshot: approved });
	const verified = await verifyPreflightRepair({ runtime, snapshot: edit.snapshot });
	assert.equal(verified.passed, true);
	return { root, f, runtime, card, tree, specHash, planHash, edit, verified };
}

test('@ac AC-03 @case AC-03.3 approved continuation selects only after both verification gates', async (t) => {
	const x = await fixture(t, { pendingOnly: true });
	const result = await resumePreflightRepair({ runtime: x.runtime, snapshot: x.blocked,
		response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash } });
	assert.equal(result.state, 'SNAPSHOT_GENERATION');
	assert.notEqual(result.targetTreeSha, x.tree);
	assert.equal(result.semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').targetTreeSha, result.targetTreeSha);
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
});

test('@ac AC-02 @case AC-02.2 stopping the continuation does not execute or edit', async (t) => {
	const x = await fixture(t, { pendingOnly: true });
	const result = await resumePreflightRepair({ runtime: x.runtime, snapshot: x.blocked,
		response: { action: 'stop', bindingHash: x.card.bindingHash } });
	assert.equal(result.state, 'ESCALATED');
	assert.equal(result.semanticRepairsCount ?? 0, 0);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 0);
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/a.ts'), 'utf8'), 'export const a = 1;\n');
	assert.equal(x.f.governor.calls.length, 0);
});

test('@ac AC-03 @case AC-03.3 selects the verified owner revision and restarts review without changing the failed candidate', async (t) => {
	const x = await fixture(t);
	const result = applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot });
	const task = x.f.store.getTask(x.f.runId, 'impl');
	assert.equal(result.state, 'SNAPSHOT_GENERATION');
	assert.equal(result.targetTreeSha, x.edit.delta.targetTreeSha);
	assert.equal(result.integrationWorktreePath, x.edit.worktreeDir);
	assert.equal(task.targetTreeSha, x.edit.delta.targetTreeSha);
	assert.equal(task.worktreeSubdir, path.relative(path.dirname(path.dirname(x.edit.worktreeDir)), x.edit.worktreeDir));
	assert.equal(result.approvedSpecHash, x.specHash);
	assert.equal(result.taskPlanHash, x.planHash);
	assert.equal(result.semanticRepairsCount, 1);
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/a.ts'), 'utf8'), 'export const a = 1;\n');
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
	assert.equal(x.f.store.getReconciliation(`repair-${x.card.bindingHash.slice(0, 40)}`).reconciledTreeSha, result.targetTreeSha);
	const next = await createSnapshotGenerationNode(x.runtime)({ snapshot: result });
	assert.equal(next.snapshot.state, 'REVIEWING_GENERATION');
	assert.equal(next.snapshot.targetTreeSha, x.edit.delta.targetTreeSha);
	assert.throws(() => applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot }), /missing or stale/);
});

test('@ac AC-02 @case AC-02.4 drift after selection is rejected before recording a new generation', async (t) => {
	const x = await fixture(t);
	const selected = applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot });
	fs.writeFileSync(path.join(x.edit.worktreeDir, 'pkg/a.ts'), 'drift after selection\n');
	await assert.rejects(createSnapshotGenerationNode(x.runtime)({ snapshot: selected }), /does not match/);
	assert.equal(x.f.store.getGeneration(x.f.runId, selected.activeGeneration), null);
	assert.equal(x.f.store.getRun(x.f.runId).state, 'SNAPSHOT_GENERATION');
});

test('@ac AC-02 @case AC-02.4 candidate drift prevents selecting a previously verified revision', async (t) => {
	const x = await fixture(t);
	fs.writeFileSync(path.join(x.edit.worktreeDir, 'pkg/a.ts'), 'drift\n');
	assert.throws(() => applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot }), /does not match/);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').targetTreeSha, x.tree);
	assert.equal(x.f.store.getRun(x.f.runId).state, 'ESCALATED');
});

test('@ac AC-02 @case AC-02.1 changed repair budget prevents selecting a verified revision', async (t) => {
	const x = await fixture(t);
	x.f.store.updateTaskStatus(x.f.runId, 'impl', { repairCount: 2 });
	assert.throws(() => applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot }),
		/authorization or owner changed/);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').targetTreeSha, x.tree);
	assert.equal(x.f.store.getReconciliation(`repair-${x.card.bindingHash.slice(0, 40)}`), null);
});

test('@ac AC-03 @case AC-03.2 a later card cannot consume a second decision after an approved repair', async (t) => {
	const x = await fixture(t);
	const current = x.f.store.getRun(x.f.runId);
	const auth = x.f.store.getAuthorization(x.f.runId);
	const tasks = x.f.store.getTaskPlan(x.f.runId).tasks;
	const card = makePreflightRepairCard({
		runId: x.f.runId, runtimeRevision: current.runtimeRevision + 1,
		candidateTreeSha: x.tree, failedArgv: x.card.binding.failedArgv,
		diagnostic: x.card.binding.diagnostic, failureArtifactHash: x.card.binding.failureArtifactHash,
		tasks, allowedPackages: auth.allowedPackages, allowedPathPrefixes: auth.allowedPathPrefixes,
		protectedPaths: [], highRiskPaths: [], allowedOperations: auth.allowedOperations,
		runRemaining: auth.maxSemanticRepairs - current.semanticRepairsCount,
		taskRemaining: tasks[0].maxAutonomousRepairs - tasks[0].repairCount,
	});
	assert.ok(card);
	const reopened = x.runtime.transition(current, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'later-failure',
		updates: { blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', message: 'later failure',
				metadata: { preflightRepairCard: card, failurePacketArtifact: card.binding.failureArtifactHash } } },
		payload: {},
	});
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: reopened,
		response: { action: 'approve-preflight-repair', bindingHash: card.bindingHash },
	}), /stale, consumed, or outside authorization/);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 1);
});

test('@ac AC-02 @case AC-02.1 checkpoint-quality repair consumes approval and stages revision activation', (t) => {
	const f = taskQualityFixture(t, { withConsumer: true });
	f.runtime.transition = (snapshot, options) => SdlcWorkflowRuntime.prototype.transition.call(f.runtime, snapshot, options);
	const initial = f.store.getRun(f.runId);
	const failureArtifactHash = f.artifacts.writeJson('failure-packet', { status: 'failed' });
	const diagnostic = { pass: false, paths: ['src/b.ts'], testFile: 'src/b.spec.mjs',
		candidateTreeSha: f.tree, failedArgv: ['pnpm', 'run', 'verify'] };
	const card = makePreflightRepairCard({ runId: f.runId, runtimeRevision: initial.runtimeRevision + 1,
		candidateTreeSha: f.tree, failedArgv: diagnostic.failedArgv, diagnostic, failureArtifactHash,
		tasks: f.plan.tasks, allowedPackages: f.auth.allowedPackages, allowedPathPrefixes: f.auth.allowedPathPrefixes,
		protectedPaths: [], highRiskPaths: [], allowedOperations: f.auth.allowedOperations,
		runRemaining: f.auth.maxSemanticRepairs, taskRemaining: 2 });
	assert.ok(card);
	const pending = f.runtime.transition(initial, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'checkpoint-quality-preflight',
		updates: { approvedSpecHash: f.snapshot.approvedSpecHash, approvedPlanPolicyHash: f.snapshot.approvedPlanPolicyHash,
			taskPlanHash: f.snapshot.taskPlanHash,
			taskPlanFrozen: true, targetTreeSha: f.tree, integrationWorktreePath: f.rootDir,
			blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', message: 'failed',
				metadata: { preflightRepairCard: card, failurePacketArtifact: failureArtifactHash } } }, payload: {},
	});
	const consumed = consumePreflightRepairDecision({
		runtime: f.runtime, snapshot: pending,
		response: { action: 'approve-preflight-repair', bindingHash: card.bindingHash },
	});
	assert.equal(consumed.blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED');
});

test('@ac AC-02 @case AC-02.1 a failed transition rolls back task revision selection', async (t) => {
	const x = await fixture(t);
	x.runtime.transition = () => { throw new Error('injected selection failure'); };
	assert.throws(() => applyVerifiedPreflightRepair({ runtime: x.runtime, snapshot: x.verified.snapshot }), /injected selection failure/);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').targetTreeSha, x.tree);
	assert.equal(x.f.store.getRun(x.f.runId).runtimeRevision, x.verified.snapshot.runtimeRevision);
	assert.equal(x.f.store.getReconciliation(`repair-${x.card.bindingHash.slice(0, 40)}`), null);
});
