import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makePreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { executeApprovedPreflightRepairEdit } from '../execution/preflight-repair-executor.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { makeFixture } from '../testing/test-support.mjs';
import { SdlcWorkflowRuntime } from './graph.ts';
import { verifyPreflightRepair } from './preflight-repair-verifier.ts';
import { claimPreflightRepairExecution, consumePreflightRepairDecision } from './preflight-repair-decision.ts';

function fixture(t, { script = [], execCli, onBoundary, candidateChanges = false, verificationProfile = false } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-decision-'));
	const f = makeFixture('preflight-semantic-decision', script);
	t.after(() => { f.close(); fs.rmSync(root, { recursive: true, force: true }); });
	const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(root, '.agents'));
	fs.mkdirSync(path.join(root, 'pkg/src'), { recursive: true });
	fs.writeFileSync(path.join(root, '.agents/sdlc-host.json'), JSON.stringify({
		schemaVersion: '1.7.0', profileId: 'fixture', repositoryId: 'fixture', adapter: 'default',
		...(verificationProfile ? { workspace: { repositoryScopes: ['pkg'] },
			verify: { argv: ['pnpm', 'run', 'verify'], coverage: { mode: 'all' } } } : {}),
	}));
	fs.writeFileSync(path.join(root, 'pkg/src/a.ts'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(root, 'pkg/src/other.ts'), 'export const other = 1;\n');
	fs.writeFileSync(path.join(root, '.gitignore'), 'tools/\nnode_modules/\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	let tree = git(['rev-parse', 'HEAD^{tree}']);
	if (candidateChanges) {
		fs.writeFileSync(path.join(root, 'pkg/src/a.ts'), 'export const a = 2;\n');
		fs.writeFileSync(path.join(root, 'pkg/src/untracked.ts'), 'export const untracked = 1;\n');
		const index = path.join(root, '.git/repair-test-index');
		const env = { ...process.env, GIT_INDEX_FILE: index };
		execFileSync('git', ['read-tree', base], { cwd: root, env });
		execFileSync('git', ['add', '-A'], { cwd: root, env });
		tree = execFileSync('git', ['write-tree'], { cwd: root, env, encoding: 'utf8' }).trim();
		fs.unlinkSync(index);
	}
	const spec = 'b'.repeat(64);
	const planHash = 'c'.repeat(64);
	const runtime = new SdlcWorkflowRuntime({
		runtimeStore: f.store, artifactStore: f.artifacts, registry: f.registry, governor: f.governor, rootDir: root,
		...(execCli ? { execCli } : {}), ...(onBoundary ? { onBoundary } : {}),
	});
	const initial = runtime.initialize({ runId: f.runId, goal: 'Repair preflight' });
	f.store.saveTaskPlan({
		schemaVersion: '1.0.0', runId: f.runId, planPolicyHash: planHash, baseCommitSha: base, isParallel: false,
		tasks: [{
			taskId: 'impl', title: 'Implement', targetPackage: 'pkg', pathPrefixes: ['pkg/src/a.ts'],
			authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['application'], dependsOn: [], status: 'completed',
			integrationOrder: 0, worktreeSubdir: 'worktrees/impl', baseCommitSha: base, parentTreeSha: tree,
			parentCommitSha: base, targetTreeSha: tree, patchHash: 'd'.repeat(64), repairCount: 0, maxAutonomousRepairs: 2,
		}], integrationOrder: ['impl'], createdAt: new Date().toISOString(),
	});
	const auth = createDefaultAuthorizationEnvelope({
		runId: f.runId, approvedSpecHash: spec, repositoryId: 'fixture', rootDir: root, baseCommitSha: base,
		allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'],
	});
	f.store.saveAuthorization(auth);
	const failureArtifactHash = f.artifacts.writeJson('failure-packet', {
		status: 'failed', sanitizedOutput: 'expected value 3, received 2',
	});
	const diagnostic = { pass: false, paths: ['pkg/src/a.ts'], testFile: 'pkg/a.spec.ts', candidateTreeSha: tree, failedArgv: ['pnpm', 'run', 'verify'] };
	const card = makePreflightRepairCard({
		runId: f.runId, runtimeRevision: initial.runtimeRevision + 1, candidateTreeSha: tree, failedArgv: diagnostic.failedArgv,
		diagnostic, failureArtifactHash, tasks: f.store.getTaskPlan(f.runId).tasks, allowedPackages: auth.allowedPackages,
		allowedPathPrefixes: auth.allowedPathPrefixes, protectedPaths: [], highRiskPaths: [],
		allowedOperations: auth.allowedOperations, runRemaining: auth.maxSemanticRepairs, taskRemaining: 2,
	});
	assert.ok(card);
	const state = runtime.transition(initial, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'preflight-failure',
		updates: { approvedSpecHash: spec, taskPlanHash: planHash, taskPlanFrozen: true, targetTreeSha: tree,
			integrationWorktreePath: root, blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', message: 'failed',
				metadata: { preflightRepairCard: card, failurePacketArtifact: failureArtifactHash } } },
		payload: {},
	});
	return { root, f, runtime, state, card, tree };
}

const editActions = [
	{ action: { kind: 'tool_call', toolName: 'write_file',
		parameters: { path: 'pkg/src/a.ts', content: 'export const a = 3;\n', acknowledgedShrink: true } } },
	{ action: { kind: 'complete', summary: 'Repaired' } },
];

function approve(x) {
	return consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state,
		response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	});
}

test('@ac AC-02 @case AC-02.1 an approved edit captures only its repair on the complete failed candidate', async (t) => {
	const commands = [];
	const x = fixture(t, { script: editActions, candidateChanges: true,
		execCli: (command, args, options) => { commands.push({ command, args, cwd: options.cwd }); return ''; } });
	const originalIndex = execFileSync('git', ['write-tree'], { cwd: x.root, encoding: 'utf8' }).trim();
	const result = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	assert.equal(result.execution.status, 'completed');
	assert.deepEqual(result.delta.changedFiles, ['pkg/src/a.ts']);
	assert.notEqual(result.delta.targetTreeSha, x.tree);
	assert.equal(fs.readFileSync(path.join(result.worktreeDir, 'pkg/src/untracked.ts'), 'utf8'), 'export const untracked = 1;\n');
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/src/a.ts'), 'utf8'), 'export const a = 2;\n');
	assert.equal(execFileSync('git', ['write-tree'], { cwd: x.root, encoding: 'utf8' }).trim(), originalIndex);
	assert.ok(commands.some((call) => call.command === 'pnpm' && call.args.join(' ') === 'run verify' && call.cwd === result.worktreeDir));
	assert.match(x.f.governor.calls[0].prompt, /expected value 3, received 2/);
	assert.equal(x.f.store.getRun(x.f.runId).lastError.metadata.preflightRepairStarted, true);
	assert.equal(x.f.store.getRun(x.f.runId).lastError.metadata.preflightRepairEditArtifact, result.editArtifact);
	assert.equal(x.f.artifacts.readJson(result.editArtifact).candidateTreeSha, result.delta.targetTreeSha);
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
});

test('@ac AC-03 @case AC-03.2 a repeated command failure captures a separate candidate without retry', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, execCli: (command, args) => {
		if (command === 'pnpm' && args.join(' ') === 'run verify') {
			attempts += 1;
			throw Object.assign(new Error('still failing'), { status: 1, stderr: 'still failing' });
		}
		return '';
	} });
	const result = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	assert.equal(result.execution.status, 'failed');
	assert.equal(attempts, 1);
	const artifact = x.f.artifacts.readJson(result.editArtifact);
	assert.equal(artifact.candidateTreeSha, result.delta.targetTreeSha);
	assert.equal(artifact.executionStatus, 'failed');
	assert.match(artifact.verificationFailure.output, /still failing/);
	assert.equal(artifact.originalFailureArtifactHash, x.card.binding.failureArtifactHash);
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
});

test('@ac AC-03 @case AC-03.3 reruns both gates and records candidate-bound evidence without delivery', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, verificationProfile: true,
		execCli: (command, args) => { if (command === 'pnpm' && args.join(' ') === 'run verify') attempts += 1; return ''; } });
	const edit = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	const result = await verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot });
	const evidence = x.f.artifacts.readJson(result.evidenceArtifact);
	assert.equal(result.passed, true);
	assert.equal(attempts, 3);
	assert.equal(evidence.candidateTreeSha, edit.delta.targetTreeSha);
	assert.equal(evidence.binding.targetTreeSha, edit.delta.targetTreeSha);
	assert.equal(evidence.originalFailureArtifactHash, x.card.binding.failureArtifactHash);
	assert.equal(result.snapshot.state, 'ESCALATED');
	await assert.rejects(verifyPreflightRepair({ runtime: x.runtime, snapshot: result.snapshot }), /already started/);
});

test('@ac AC-03 @case AC-03.2 a repeated post-capture failure records new evidence without another retry', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, verificationProfile: true, execCli: (command, args) => {
		if (command === 'pnpm' && args.join(' ') === 'run verify' && ++attempts === 2) {
			throw Object.assign(new Error('still failing'), { status: 1, signal: null, stderr: 'still failing' });
		}
		return '';
	} });
	const edit = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	const result = await verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot });
	const evidence = x.f.artifacts.readJson(result.evidenceArtifact);
	assert.equal(result.passed, false);
	assert.equal(attempts, 2);
	assert.equal(evidence.candidateTreeSha, edit.delta.targetTreeSha);
	assert.equal(evidence.stage, 'failed-command');
	assert.ok(evidence.failureArtifact);
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
	await assert.rejects(verifyPreflightRepair({ runtime: x.runtime, snapshot: result.snapshot }), /already started/);
});

test('@ac AC-03 @case AC-03.2 integration failure after the rerun stops with its own evidence', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, verificationProfile: true, execCli: (command, args) => {
		if (command === 'pnpm' && args.join(' ') === 'run verify' && ++attempts === 3) {
			throw Object.assign(new Error('integration failed'), { status: 1, signal: null, stderr: 'integration failed' });
		}
		return '';
	} });
	const edit = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	const result = await verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot });
	const evidence = x.f.artifacts.readJson(result.evidenceArtifact);
	assert.equal(result.passed, false);
	assert.equal(attempts, 3);
	assert.equal(evidence.stage, 'integration');
	assert.equal(evidence.candidateTreeSha, edit.delta.targetTreeSha);
	assert.ok(evidence.failureArtifact);
	assert.equal(x.f.artifacts.readJson(x.card.binding.failureArtifactHash).status, 'failed');
});

test('@ac AC-02 @case AC-02.4 changed verification argv is rejected before rerunning either gate', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, verificationProfile: true,
		execCli: (command, args) => { if (command === 'pnpm' && args.join(' ') === 'run verify') attempts += 1; return ''; } });
	const edit = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	const profilePath = path.join(edit.worktreeDir, '.agents/sdlc-host.json');
	const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	profile.verify.argv = ['pnpm', 'run', 'other'];
	fs.writeFileSync(profilePath, JSON.stringify(profile));
	await assert.rejects(verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot }), /command changed/);
	assert.equal(attempts, 1);
	assert.notEqual(x.f.store.getRun(x.f.runId).lastError.metadata.preflightRepairVerificationStarted, true);
});

test('@ac AC-02 @case AC-02.4 candidate drift during verification requires adjudication', async (t) => {
	let attempts = 0;
	const x = fixture(t, { script: editActions, verificationProfile: true, execCli: (command, args, options) => {
		if (command === 'pnpm' && args.join(' ') === 'run verify' && ++attempts === 2) {
			fs.writeFileSync(path.join(options.cwd, 'pkg/src/a.ts'), 'drift\n');
		}
		return '';
	} });
	const edit = await executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) });
	await assert.rejects(verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot }), /does not match/);
	assert.equal(x.f.store.getRun(x.f.runId).lastError.metadata.preflightRepairVerificationStarted, true);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	await assert.rejects(verifyPreflightRepair({ runtime: x.runtime, snapshot: edit.snapshot }), /stale or already started/);
});

test('@ac AC-02 @case AC-02.4 interruption after execution claim cannot replay or refund the approval', async (t) => {
	const x = fixture(t, { onBoundary: async () => { throw new Error('interrupted'); } });
	const approved = approve(x);
	await assert.rejects(executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approved }), /interrupted/);
	await assert.rejects(executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approved }));
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 1);
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/src/a.ts'), 'utf8'), 'export const a = 1;\n');
});

test('@ac AC-03 @case AC-03.1 an unchanged candidate cannot produce an edit result', async (t) => {
	const x = fixture(t, { script: [{ action: { kind: 'complete', summary: 'No edits' } }], execCli: () => '' });
	await assert.rejects(executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) }),
		/did not change the candidate/);
});

test('@ac AC-02 @case AC-02.1 a verification side effect outside the approved paths is rejected', async (t) => {
	const x = fixture(t, { script: editActions, execCli: (command, args, options) => {
		if (args.join(' ') === 'run verify') fs.writeFileSync(path.join(options.cwd, 'pkg/src/other.ts'), 'outside\n');
		return '';
	} });
	await assert.rejects(executeApprovedPreflightRepairEdit({ runtime: x.runtime, snapshot: approve(x) }),
		/outside task authored\/generated paths/);
});

test('@ac AC-02 @case AC-02.1 approval atomically records one run and task repair before edits', (t) => {
	const x = fixture(t);
	const result = consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	});
	assert.equal(result.lastError.metadata.preflightRepairConsumed, true);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 1);
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/src/a.ts'), 'utf8'), 'export const a = 1;\n');
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	}));
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
});

test('@ac AC-02 @case AC-02.2 stop consumes the card without spending budget or changing source', (t) => {
	const x = fixture(t);
	const result = consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'stop', bindingHash: x.card.bindingHash },
	});
	assert.equal(result.lastError.metadata.preflightRepairConsumed, true);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount ?? 0, 0);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 0);
	assert.equal(fs.readFileSync(path.join(x.root, 'pkg/src/a.ts'), 'utf8'), 'export const a = 1;\n');
});

test('@ac AC-02 @case AC-02.4 stale replies and a changed candidate do not consume approval', (t) => {
	const x = fixture(t);
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: 'f'.repeat(64) },
	}));
	fs.writeFileSync(path.join(x.root, 'pkg/src/a.ts'), 'changed\n');
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	}));
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount ?? 0, 0);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 0);
});

test('@ac AC-02 @case AC-02.3 an exhausted task budget cannot consume an old offer', (t) => {
	const x = fixture(t);
	x.f.store.updateTaskStatus(x.f.runId, 'impl', { repairCount: 2 });
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	}));
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 2);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount ?? 0, 0);
});

test('@ac AC-02 @case AC-02.1 a failed transition rolls back the task budget reservation', (t) => {
	const x = fixture(t);
	x.runtime.transition = () => { throw new Error('injected persistence failure'); };
	assert.throws(() => consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	}), /injected persistence failure/);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 0);
	assert.equal(x.f.store.getRun(x.f.runId).runtimeRevision, x.state.runtimeRevision);
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount ?? 0, 0);
});

test('@ac AC-02 @case AC-02.4 claiming an approved execution is durable and cannot be replayed', (t) => {
	const x = fixture(t);
	const approved = consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	});
	const claimed = claimPreflightRepairExecution({ runtime: x.runtime, snapshot: approved });
	assert.equal(claimed.lastError.metadata.preflightRepairStarted, true);
	assert.throws(() => claimPreflightRepairExecution({ runtime: x.runtime, snapshot: approved }));
	assert.throws(() => claimPreflightRepairExecution({ runtime: x.runtime, snapshot: claimed }));
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 1);
});

test('@ac AC-02 @case AC-02.4 candidate drift after approval prevents execution without refund', (t) => {
	const x = fixture(t);
	const approved = consumePreflightRepairDecision({
		runtime: x.runtime, snapshot: x.state, response: { action: 'approve-preflight-repair', bindingHash: x.card.bindingHash },
	});
	fs.writeFileSync(path.join(x.root, 'pkg/src/a.ts'), 'changed after approval\n');
	assert.throws(() => claimPreflightRepairExecution({ runtime: x.runtime, snapshot: approved }));
	assert.equal(x.f.store.getRun(x.f.runId).semanticRepairsCount, 1);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 1);
});
