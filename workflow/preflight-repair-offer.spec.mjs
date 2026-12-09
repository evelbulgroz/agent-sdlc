import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { canonicalJson, sha256 } from '../policy/contracts.ts';
import { executePreflightVerifier } from '../review/verifier.ts';
import { makeFixture } from '../testing/test-support.mjs';
import { SdlcWorkflowRuntime } from './graph.ts';
import { executePreflightForSnapshot } from './preflight-gate.ts';
import { buildVerifiedPreflightRepairOffer } from './preflight-repair-offer.ts';
import { computeContinuation } from '../cli/continuation.ts';
import { projectHostInvocation } from '../cli/host-invocation.ts';

async function fixture(t) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-offer-'));
	const f = makeFixture('preflight-repair-offer');
	t.after(() => { f.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
	const git = (args, options = {}) => String(execFileSync('git', args, { cwd: rootDir, ...options })).trim();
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
	const base = git(['rev-parse', 'HEAD']);
	const tree = git(['rev-parse', 'HEAD^{tree}']);
	const runtime = new SdlcWorkflowRuntime({ runtimeStore: f.store, artifactStore: f.artifacts,
		registry: f.registry, governor: f.governor, rootDir });
	const initial = runtime.initialize({ runId: f.runId, goal: 'Repair failed preflight' });
	const planHash = 'c'.repeat(64), specHash = 'b'.repeat(64);
	f.store.saveTaskPlan({
		schemaVersion: '1.0.0', runId: f.runId, planPolicyHash: planHash, baseCommitSha: base, isParallel: false,
		tasks: [{ taskId: 'impl', title: 'Implement', targetPackage: 'pkg', pathPrefixes: ['pkg/a.ts'],
			authoredPaths: ['pkg/a.ts'], deliveryLayers: ['application'], dependsOn: [], status: 'completed',
			integrationOrder: 0, worktreeSubdir: 'worktrees/impl', baseCommitSha: base, parentTreeSha: tree,
			parentCommitSha: base, targetTreeSha: tree, patchHash: crypto.createHash('sha256').digest('hex'),
			repairCount: 0, maxAutonomousRepairs: 2 }],
		integrationOrder: ['impl'], createdAt: new Date().toISOString(),
	});
	const auth = createDefaultAuthorizationEnvelope({ runId: f.runId, approvedSpecHash: specHash,
		repositoryId: 'fixture', rootDir, baseCommitSha: base, allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'] });
	f.store.saveAuthorization(auth);
	const snapshot = { ...initial, state: 'VERIFYING_PREFLIGHT', approvedSpecHash: specHash,
		taskPlanHash: planHash, taskPlanFrozen: true, targetTreeSha: tree, integrationWorktreePath: rootDir };
	f.store.database.prepare('UPDATE runs SET state=?,state_json=?,state_hash=? WHERE run_id=?')
		.run(snapshot.state, canonicalJson(snapshot), sha256(snapshot), f.runId);
	const argv = ['node', 'verify.mjs', base];
	const diagnostic = { pass: false, paths: ['pkg/a.ts'], testFile: 'pkg/a.spec.ts', candidateTreeSha: tree, failedArgv: argv };
	const result = await executePreflightVerifier({
		runId: f.runId, worktreeDir: rootDir, rootDir, baseCommitSha: base, targetTreeSha: tree,
		targetPaths: auth.allowedPathPrefixes, allowedPackages: auth.allowedPackages,
		candidateWorkspace: auth.candidateWorkspace, candidateCoverage: auth.candidateCoverage,
		artifactStore: f.artifacts,
		execCli: () => {
			fs.writeFileSync(path.join(rootDir, 'result.json'), JSON.stringify({
				status: 'FAIL', canonical: false, exitCode: 1, base, gitHeadSha: base,
				integrationDiagnostics: { schemaVersion: '1', testFailure: diagnostic },
			}));
			throw Object.assign(new Error('test failed'), { status: 1, signal: null, stderr: 'test failed pkg/a.ts' });
		},
	});
	assert.equal(result.status, 'FAIL');
	assert.deepEqual(result.boundTestFailure, diagnostic);
	return { rootDir, f, runtime, auth, snapshot, result, tree };
}

test('@ac AC-01 @case AC-01.1 offers only a freshly bound failure with reconstructible task history', async (t) => {
	const x = await fixture(t);
	const card = buildVerifiedPreflightRepairOffer(x);
	assert.ok(card);
	assert.equal(card.binding.runtimeRevision, x.snapshot.runtimeRevision + 1);
	assert.equal(card.binding.candidateTreeSha, x.tree);
	assert.equal(card.binding.taskId, 'impl');
	assert.deepEqual(card.binding.editablePaths, ['pkg/a.ts']);
	assert.equal(card.binding.failureArtifactHash, x.result.outputArtifact);
	assert.equal(x.f.store.getRun(x.f.runId).runtimeRevision, x.snapshot.runtimeRevision);
});

test('@ac AC-01 @case AC-01.1 a real failed preflight publishes a bound answer card', async (t) => {
	const x = await fixture(t);
	const base = x.auth.baseCommitSha;
	x.runtime.execCli = () => {
		fs.writeFileSync(path.join(x.rootDir, 'result.json'), JSON.stringify({
			status: 'FAIL', canonical: false, exitCode: 1, base, gitHeadSha: base,
			integrationDiagnostics: x.result.integrationDiagnostics,
		}));
		throw Object.assign(new Error('test failed'), { status: 1, signal: null, stderr: 'test failed pkg/a.ts' });
	};
	const { snapshot } = await executePreflightForSnapshot(x.runtime, x.snapshot);
	assert.equal(snapshot.blockedReason, 'PREFLIGHT_SEMANTIC_REPAIR_PENDING');
	assert.equal(snapshot.lastError.metadata.preflightRepairCard.binding.candidateTreeSha, x.tree);
	const options = { authorization: x.auth, highRiskPaths: [] };
	assert.equal(computeContinuation(snapshot, options).action, 'answer');
	assert.deepEqual(projectHostInvocation(snapshot, options).responseSlots.choices, ['approve-preflight-repair', 'stop']);
	assert.equal(x.f.store.getTask(x.f.runId, 'impl').repairCount, 0);
});

test('@ac AC-01 @case AC-01.4 missing, mixed, unbound, or out-of-scope verifier results do not offer repair', async (t) => {
	const x = await fixture(t);
	for (const result of [
		{ ...x.result, boundTestFailure: undefined },
		{ ...x.result, outputArtifact: null },
		{ ...x.result, exitCode: 0 },
		{ ...x.result, outputArtifact: x.f.artifacts.writeJson('other-failure', { status: 'failed' }) },
		{ ...x.result, repairable: false },
		{ ...x.result, candidateVerification: { reason: 'UNVERIFIED_PATH', candidateTreeSha: x.tree, unverifiedPaths: ['pkg/a.ts'] } },
		{ ...x.result, failurePacket: { ...x.result.failurePacket, classification: 'infrastructure_failure' } },
		{ ...x.result, integrationDiagnostics: { ...x.result.integrationDiagnostics, coverageFloor: { pass: false, paths: ['pkg/a.ts'] } } },
		{ ...x.result, boundTestFailure: { ...x.result.boundTestFailure, failedArgv: ['other'] } },
	]) assert.equal(buildVerifiedPreflightRepairOffer({ ...x, result }), null);
});

test('@ac AC-02 @case AC-02.3 exhausted budget or inconsistent task history cannot open a repair card', async (t) => {
	const x = await fixture(t);
	assert.equal(buildVerifiedPreflightRepairOffer({ ...x,
		snapshot: { ...x.snapshot, semanticRepairsCount: x.auth.maxSemanticRepairs } }), null);
	x.f.store.updateTaskStatus(x.f.runId, 'impl', { repairCount: 2 });
	assert.equal(buildVerifiedPreflightRepairOffer(x), null);
	x.f.store.updateTaskStatus(x.f.runId, 'impl', { repairCount: 0, patchHash: '0'.repeat(64) });
	assert.equal(buildVerifiedPreflightRepairOffer(x), null);
});

test('@ac AC-02 @case AC-02.4 candidate drift or prior consumption cannot open a repair card', async (t) => {
	const x = await fixture(t);
	fs.writeFileSync(path.join(x.rootDir, 'pkg/a.ts'), 'changed\n');
	assert.equal(buildVerifiedPreflightRepairOffer(x), null);
	fs.writeFileSync(path.join(x.rootDir, 'pkg/a.ts'), 'export const a = 1;\n');
	const consumed = x.runtime.transition(x.snapshot, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: 'consumed',
		updates: {}, payload: { preflightRepairConsumed: true },
	});
	assert.equal(buildVerifiedPreflightRepairOffer({ ...x, snapshot: consumed }), null);
});
