import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRuntimeDirectory } from '../persistence/run-paths.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { FakeModelGovernor } from '../testing/fake-model-governor.ts';
import { checkpointState } from '../testing/cli-test-support.ts';
import { executePreflightForSnapshot } from '../workflow/preflight-gate.ts';
import { runCli } from './cli.ts';
import { openContext } from './run-context.ts';
import { shellReply, shellStatus } from './shell-driver.ts';

async function fixture(t) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-shell-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const git = (args) => String(execFileSync('git', args, { cwd: rootDir })).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(rootDir, '.agents'));
	fs.mkdirSync(path.join(rootDir, 'pkg'));
	fs.writeFileSync(path.join(rootDir, '.agents/sdlc-host.json'), JSON.stringify({
		schemaVersion: '1.7.0', profileId: 'fixture', repositoryId: 'fixture', adapter: 'default',
		workspace: { repositoryScopes: ['pkg'] },
		verify: { argv: ['node', 'verify.mjs', '{baseSha}'], resultPath: 'result.json', coverage: { mode: 'all' } },
	}));
	fs.writeFileSync(path.join(rootDir, '.gitignore'), 'result.json\n.agent-sdlc/\ntools/\n');
	fs.writeFileSync(path.join(rootDir, 'pkg/a.ts'), 'export const a = 1;\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']), tree = git(['rev-parse', 'HEAD^{tree}']);
	const runId = `2026-11-01-repair-shell-${crypto.randomUUID().slice(0, 8)}`;
	createRuntimeDirectory(runId, rootDir);
	const governor = new FakeModelGovernor();
	const diagnostic = { pass: false, paths: ['pkg/a.ts'], testFile: 'pkg/a.spec.ts',
		candidateTreeSha: tree, failedArgv: ['node', 'verify.mjs', base] };
	const failVerify = () => {
		fs.writeFileSync(path.join(rootDir, 'result.json'), JSON.stringify({
			status: 'FAIL', canonical: false, exitCode: 1, base, gitHeadSha: base,
			integrationDiagnostics: { schemaVersion: '1', testFailure: diagnostic },
		}));
		throw Object.assign(new Error('test failed'), { status: 1, signal: null, stderr: 'test failed pkg/a.ts' });
	};
	const context = openContext({ rootDir, runId, governor, execCli: failVerify });
	const initial = context.runtime.initialize({ runId, goal: 'Repair failed preflight' });
	const specHash = 'b'.repeat(64), planHash = 'c'.repeat(64);
	context.store.saveTaskPlan({
		schemaVersion: '1.0.0', runId, planPolicyHash: planHash, baseCommitSha: base, isParallel: false,
		tasks: [{ taskId: 'impl', title: 'Implement', targetPackage: 'pkg', pathPrefixes: ['pkg/a.ts'],
			authoredPaths: ['pkg/a.ts'], deliveryLayers: ['application'], dependsOn: [], status: 'completed',
			integrationOrder: 0, worktreeSubdir: 'worktrees/impl', baseCommitSha: base, parentTreeSha: tree,
			parentCommitSha: base, targetTreeSha: tree, patchHash: crypto.createHash('sha256').digest('hex'),
			repairCount: 0, maxAutonomousRepairs: 2 }],
		integrationOrder: ['impl'], createdAt: new Date().toISOString(),
	});
	const auth = createDefaultAuthorizationEnvelope({ runId, approvedSpecHash: specHash, repositoryId: 'fixture',
		rootDir, baseCommitSha: base, allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'] });
	context.store.saveAuthorization(auth);
	const prior = context.runtime.transition(initial, {
		to: 'BLOCKED', eventType: 'RUN_BLOCKED', causalId: 'fixture-blocked',
		updates: { approvedSpecHash: specHash, taskPlanHash: planHash, taskPlanFrozen: true,
			targetTreeSha: tree, integrationWorktreePath: rootDir, blockedReason: 'FIXTURE_BLOCKED' }, payload: {},
	});
	const snapshot = context.runtime.transition(prior, {
		to: 'VERIFYING_PREFLIGHT', eventType: 'RESUME_FROM_ESCALATION', causalId: 'fixture-preflight',
		updates: { blockedReason: null }, payload: {},
	});
	const offered = (await executePreflightForSnapshot(context.runtime, snapshot)).snapshot;
	assert.equal(offered.blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_PENDING');
	await checkpointState(context.runtime, offered);
	await context.projection.reconcile();
	context.store.close();
	return { rootDir, runId, governor, offered };
}

test('@ac AC-02 @case AC-02.2 shell stop consumes the actual preflight card without edits or budget', async (t) => {
	const x = await fixture(t);
	const reply = path.join(x.rootDir, 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'stop',
		bindingHash: x.offered.lastError.metadata.preflightRepairCard.bindingHash }));
	const result = await shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir,
		runCliFn: runCli, engineOptions: { governor: x.governor } });
	assert.equal(result.state, 'ESCALATED');
	assert.equal(result.blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED');
	assert.equal(result.continuation.action, 'stop');
	assert.equal(fs.readFileSync(path.join(x.rootDir, 'pkg/a.ts'), 'utf8'), 'export const a = 1;\n');
	assert.equal(x.governor.calls.length, 0);
});

test('@ac AC-02 @case AC-02.4 shell rejects a stale binding without consuming the card', async (t) => {
	const x = await fixture(t);
	const reply = path.join(x.rootDir, 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: '0'.repeat(64) }));
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir,
		runCliFn: runCli, engineOptions: { governor: x.governor } }), /stale/);
	const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor: x.governor });
	try {
		assert.equal(context.store.getRun(x.runId).blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_PENDING');
		assert.equal(context.store.getTask(x.runId, 'impl').repairCount, 0);
	} finally { context.store.close(); }
});

test('@ac AC-03 @case AC-03.3 shell approval reruns verification and reaches a fresh review generation', async (t) => {
	const x = await fixture(t);
	const reply = path.join(x.rootDir, '.agent-sdlc', 'reply.json');
	const card = x.offered.lastError.metadata.preflightRepairCard;
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: card.bindingHash }));
	const governor = new FakeModelGovernor([
		{ action: { kind: 'tool_call', toolName: 'write_file',
			parameters: { path: 'pkg/a.ts', content: 'export const a = 2;\n', acknowledgedShrink: true } } },
		{ action: { kind: 'complete', summary: 'Repaired' } },
	]);
	const base = card.binding.failedArgv.at(-1);
	let verifies = 0;
	const execCli = (command, args, options) => {
		if (command === 'node' && args[0] === 'verify.mjs') {
			verifies++;
			fs.writeFileSync(path.join(options.cwd, 'result.json'), JSON.stringify({
				status: 'OK', canonical: true, exitCode: 0, base, gitHeadSha: base,
			}));
		}
		return '';
	};
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor, execCli, onBoundary: (name) => {
			if (name === 'generation-materialized-transition-recorded') throw new Error('test stops at fresh review');
		} } }), /test stops at fresh review/);
	const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor });
	try {
		const state = context.store.getRun(x.runId);
		assert.equal(state.state, 'REVIEWING_GENERATION');
		assert.notEqual(state.targetTreeSha, card.binding.candidateTreeSha);
		assert.equal(state.semanticRepairsCount, 1);
		assert.equal(verifies, 3);
		assert.equal(context.store.getTask(x.runId, 'impl').targetTreeSha, state.targetTreeSha);
		assert.equal(context.artifacts.readJson(card.binding.failureArtifactHash).classification, 'test_failure');
		assert.equal(fs.readFileSync(path.join(x.rootDir, 'pkg/a.ts'), 'utf8'), 'export const a = 1;\n');
	} finally { context.store.close(); }
});

test('@ac AC-03 @case AC-03.2 repeated verification failure preserves both candidate diagnostics without retry', async (t) => {
	const x = await fixture(t);
	const card = x.offered.lastError.metadata.preflightRepairCard;
	const reply = path.join(x.rootDir, '.agent-sdlc', 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: card.bindingHash }));
	const governor = new FakeModelGovernor([
		{ action: { kind: 'tool_call', toolName: 'write_file',
			parameters: { path: 'pkg/a.ts', content: 'export const a = 2;\n', acknowledgedShrink: true } } },
		{ action: { kind: 'complete', summary: 'Repaired' } },
	]);
	let verifies = 0;
	const execCli = (command, args) => {
		if (command === 'node' && args[0] === 'verify.mjs') {
			verifies++;
			throw Object.assign(new Error('still failing'), { status: 1, signal: null, stderr: 'still failing' });
		}
		return '';
	};
	const result = await shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor, execCli } });
	assert.equal(result.state, 'ESCALATED');
	assert.equal(result.continuation.action, 'stop');
	assert.equal(verifies, 1);
	const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor });
	try {
		const state = context.store.getRun(x.runId);
		const edit = context.artifacts.readJson(state.lastError.metadata.preflightRepairEditArtifact);
		assert.equal(state.semanticRepairsCount, 1);
		assert.equal(context.store.getTask(x.runId, 'impl').repairCount, 1);
		assert.equal(context.artifacts.readJson(card.binding.failureArtifactHash).classification, 'test_failure');
		assert.equal(edit.originalFailureArtifactHash, card.binding.failureArtifactHash);
		assert.notEqual(edit.candidateTreeSha, card.binding.candidateTreeSha);
		assert.equal(edit.verificationFailure.exitCode, 1);
		assert.match(edit.verificationFailure.output, /still failing/);
	} finally { context.store.close(); }
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir,
		runCliFn: runCli, engineOptions: { governor, execCli } }));
	assert.equal(verifies, 1);
});

test('@ac AC-02 @case AC-02.4 interruption after execution claim cannot replay or spend another repair', async (t) => {
	const x = await fixture(t);
	const card = x.offered.lastError.metadata.preflightRepairCard;
	const reply = path.join(x.rootDir, '.agent-sdlc', 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: card.bindingHash }));
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor: x.governor, onBoundary: (name) => {
			if (name === 'preflight-repair-execution-claimed') throw new Error('test interruption');
		} } }), /test interruption/);
	const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor: x.governor });
	try {
		const state = context.store.getRun(x.runId);
		assert.equal(state.blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED');
		assert.equal(state.lastError.metadata.preflightRepairStarted, true);
		assert.equal(state.semanticRepairsCount, 1);
		assert.equal(context.store.getTask(x.runId, 'impl').repairCount, 1);
		assert.equal(context.artifacts.readJson(card.binding.failureArtifactHash).classification, 'test_failure');
	} finally { context.store.close(); }
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir,
		runCliFn: runCli, engineOptions: { governor: x.governor } }));
	assert.equal(x.governor.calls.length, 0);
});

test('@ac AC-03 @case AC-03.2 an uncaptured repair with model operations stays inspectable and consumed', async (t) => {
	const x = await fixture(t);
	const card = x.offered.lastError.metadata.preflightRepairCard;
	const reply = path.join(x.rootDir, '.agent-sdlc', 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: card.bindingHash }));
	const governor = new FakeModelGovernor([{ action: { kind: 'complete', summary: 'No change' } }]);
	await assert.rejects(shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor, execCli: () => '' } }), /did not change the candidate/);
	const status = await shellStatus({ runId: x.runId, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor } });
	assert.equal(status.state, 'ESCALATED');
	assert.equal(status.continuation.action, 'stop');
	const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor });
	try {
		const state = context.store.getRun(x.runId);
		assert.equal(state.semanticRepairsCount, 1);
		assert.equal(context.store.getTask(x.runId, 'impl').repairCount, 1);
		assert.ok(state.modelOperations.length > 0);
		assert.equal(state.lastError.metadata.preflightRepairStarted, true);
		assert.equal(context.artifacts.readJson(card.binding.failureArtifactHash).classification, 'test_failure');
	} finally { context.store.close(); }
});

test('@ac AC-02 @case AC-02.4 each repair model operation is reconciled before the next request', async (t) => {
	const x = await fixture(t);
	const card = x.offered.lastError.metadata.preflightRepairCard;
	const reply = path.join(x.rootDir, '.agent-sdlc', 'reply.json');
	fs.writeFileSync(reply, JSON.stringify({ action: 'approve-preflight-repair', bindingHash: card.bindingHash }));
	const scripted = new FakeModelGovernor([
		{ action: { kind: 'tool_call', toolName: 'write_file',
			parameters: { path: 'pkg/a.ts', content: 'export const a = 2;\n', acknowledgedShrink: true } } },
		{ action: { kind: 'complete', summary: 'Repaired' } },
	]);
	let checked = false;
	const governor = { synthetic: true, execute: async (request) => {
		if (scripted.calls.length === 1) {
			const context = openContext({ rootDir: x.rootDir, runId: x.runId, governor: scripted });
			try {
				context.store.reconcile(x.runId);
				assert.equal(context.store.getRun(x.runId).modelOperations.length, 1);
				checked = true;
			} finally { context.store.close(); }
		}
		return scripted.execute(request);
	} };
	const result = await shellReply({ runId: x.runId, responseFile: reply, rootDir: x.rootDir, runCliFn: runCli,
		engineOptions: { governor, execCli: (command, args) => {
			if (command === 'node' && args[0] === 'verify.mjs') {
				throw Object.assign(new Error('still failing'), { status: 1 });
			}
			return '';
		} } });
	assert.equal(result.continuation.action, 'stop');
	assert.equal(checked, true);
});
