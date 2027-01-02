import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { taskSegmentEndpointDigest } from '@evelbulgroz/model-usage-govenor';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { claimImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { createEvent, emptyDraft, sha256, validateRuntimeState } from '../policy/contracts.ts';
import { prepareTaskSegmentBridge, recoverTaskSegmentBridge } from '../workflow/task-segment-bridge.ts';
import { approvedInputHash } from '../workflow/specification.ts';
import { workspaceFixture } from './frozen-route-workspace-fixture.mjs';

export const verificationPlan = ['Name each top-level test with both its @ac AC-nn and @case AC-nn.m tags.'];

export function bindCliTaskFixtureApproval(input, extraCase = '') {
	const pin = input.approval;
	input.draft = { ...emptyDraft('Visible values'), verificationPlan, acceptanceCriteria: [
		`AC-01: Value is visible. Given a value. Then it is visible. Cases: AC-01.1: Read value${extraCase}.`,
		...(input.extraCriteria ?? []),
	] };
	const approvedSpecHash = approvedInputHash(input.draft, pin.taskManifestHash);
	input.approval = { ...pin, ...createDefaultAuthorizationEnvelope({ ...pin, approvedSpecHash, rootDir: input.rootDir, now: input.now }),
		schemaVersion: '2.0.0' };
}

export async function registerCliTaskFixture(t, input, previous) {
	bindCliTaskFixtureApproval(input);
	const { store, frozen, db, artifactsDir, node } = workspaceFixture(t, input, previous);
	let registered;
	const governor = {
		assessImplementationRoute: input.assess,
		registerImplementationRun: binding => {
			registered = binding;
			return { runId: binding.runId, digest: sha256(binding) };
		},
	};
	await assert.rejects(node(store, { governor }), error => error.metadata?.reason === 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
	const active = validateRuntimeState({ ...frozen, state: 'EXECUTING_IMPLEMENTATION', runtimeRevision: frozen.runtimeRevision + 1 });
	store.saveTransition(frozen.runtimeRevision, active, createEvent({
		eventType: 'WORKTREE_HYDRATED', state: active, runId: active.runId, runtimeRevision: active.runtimeRevision,
		causalId: 'fixture-prepare', now: input.now,
	}));
	const { runId, runtimeRevision } = active;
	const { taskId } = input.plan.tasks[0];
	const treeSha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: input.rootDir, encoding: 'utf8' }).trim();
	store.updateTaskStatus(runId, taskId, { status: 'in_progress', parentTreeSha: treeSha });
	const attemptId = 'bridge-attempt';
	claimImplementationAttempt(store, { runId, taskId, attemptId, phase: 'task', inputTree: treeSha, runtimeRevision }, input.now);
	const runtime = runtimeStore => ({
		runtimeStore, rootDir: input.rootDir, now: () => input.now, gitCli: execFileSync,
		frozenRouteWorkspace: { governor },
		artifactStore: new ArtifactStore({ runtimeStore, artifactsDir }),
	});
	const binding = { taskId, attemptId, operationId: 'bridge:fixture' };
	return { active, runtime, store, db, treeSha, binding, registered };
}

export async function verifyRegisteredCliBridge(t, input, previous, file) {
	const { active, runtime, store, db, treeSha, binding } = await registerCliTaskFixture(t, input, previous);
	let checkOutput = 'fixture passed';
	let checks = 0;
	let disposable;
	const { lease, provider, close } = await prepareTaskSegmentBridge(runtime(store), active, binding, {
		async checkRunner({ argv, snapshotDirectory, maxOutputBytes, signal }) {
			disposable = snapshotDirectory;
			checks += 1;
			assert.deepEqual(argv, input.plan.tasks[0].verificationCommand);
			assert.equal(maxOutputBytes, 512);
			assert.equal(signal.aborted, false);
			assert.equal(fs.existsSync(path.join(snapshotDirectory, '.git')), false);
			assert.equal(fs.existsSync(path.join(snapshotDirectory, '.env.local')), false);
			assert.equal(fs.readFileSync(path.join(snapshotDirectory, file), 'utf8'), 'export const fixture = 1;\n');
			fs.writeFileSync(path.join(snapshotDirectory, file), 'disposable mutation');
			return { exitCode: 0, output: checkOutput };
		},
	});
	t.after(close);
	const signal = new AbortController().signal;
	const forbidden = { code: 'OPERATION_NOT_PERMITTED' };
	await assert.rejects(provider.connect({ ...lease, recoveryLocator: 'wrong' }, 2, signal), forbidden);
	const { url, token } = await provider.connect(lease, 8, signal);
	assert.equal(taskSegmentEndpointDigest(url), lease.endpointIdentity);
	await assert.rejects(provider.connect(lease, 2, signal), forbidden);
	const request = (method, params, headers = {}) => fetch(url, {
		method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
	});
	assert.equal((await request('tools/list', {}, { Authorization: 'Bearer wrong' })).status, 401);
	assert.equal((await request('tools/list', {}, { Origin: 'https://invalid.test' })).status, 403);
	const list = await (await request('tools/list', {})).json();
	assert.deepEqual(list.result.tools.map(tool => tool.name), ['list_paths', 'read_file', 'propose_edit', 'run_check']);
	const call = async (name, args) => (await (await request('tools/call', { name, arguments: args })).json()).result;
	const expectedRevision = { sequence: 0, treeSha };
	assert.equal((await call('run_check', {})).isError, true);
	const edit = { expectedRevision, path: file, expectedBlob: null, content: 'export const fixture = 1;\n' };
	const applied = JSON.parse((await call('propose_edit', edit)).content[0].text);
	assert.equal(applied.method, 'publish_edit');
	assert.equal(applied.proposed.sequence, 1);
	assert.equal(fs.existsSync(path.join(input.rootDir, file)), false);
	const check = { checkId: 'unit', expectedRevision: applied.proposed };
	assert.equal((await call('run_check', { ...check, checkId: 'unapproved' })).isError, true);
	assert.equal((await call('run_check', { ...check, expectedRevision })).isError, true);
	assert.equal(checks, 0);
	assert.equal(JSON.parse((await call('run_check', check)).content[0].text).output, 'fixture passed');
	assert.equal(fs.existsSync(disposable), false);
	assert.equal(fs.existsSync(path.join(input.rootDir, file)), false);
	checkOutput = `Authorization: Bearer ${'q'.repeat(32)}`;
	assert.deepEqual(JSON.parse((await call('run_check', check)).content[0].text), { code: 'INVALID_CONTRACT' });
	checkOutput = 'x'.repeat(513);
	assert.deepEqual(JSON.parse((await call('run_check', check)).content[0].text), { code: 'INPUT_OVERSIZED' });
	assert.equal(JSON.parse((await call('read_file', { expectedRevision: applied.proposed, path: file, offset: 0, limitBytes: 64 }))
		.content[0].text).content, 'export const fixture = 1;\n');
	assert.deepEqual(JSON.parse((await call('propose_edit', edit)).content[0].text), { code: 'CALL_LIMIT' });
	const restarted = new RuntimeStore(db);
	t.after(() => restarted.close());
	const recovery = recoverTaskSegmentBridge(runtime(restarted), active);
	await assert.rejects(recovery.connect(lease, 2, signal), forbidden);
	const drained = await recovery.revokeAndDrain(lease, signal);
	assert.equal(drained.fenceSequence, 2);
	assert.notEqual(drained.finalRevision, lease.initialRevision);
	assert.equal((await request('tools/list', {})).status, 401);
	assert.deepEqual(await provider.revokeAndDrain(lease, signal), drained);
	await assert.rejects(provider.connect(lease, 2, signal), forbidden);
}
