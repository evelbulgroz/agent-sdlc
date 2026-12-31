import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { commandBindingHash, commandScope } from '../host/command-evidence.ts';
import { sha256 } from '../policy/contracts.ts';
import { makeFixture } from '../testing/test-support.mjs';
import { create, declaration, newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { configurePinnedEvidencePlan, exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { bindQualityFixture, citedCandidateTest } from '../testing/pinned-preflight-fixture.mjs';
import { afterSlicePass } from './pinned-slice-membership.ts';
import { pinnedCandidatePasses } from './pinned-preflight.ts';
import { pinnedCandidateTasks } from './pinned-preflight-plan.ts';
import { pinnedCandidateFailureTask } from './pinned-host-preflight.ts';
import { pinnedHydrationTarget } from './pinned-host-preflight-phase.ts';
import { pinnedReconciliationOrder, publishPinnedReconciliation } from './pinned-task-selection.ts';

const TREE = 'e'.repeat(40);
const PROFILE = '.agents/sdlc-host.json';

function task(taskId, sliceId, status, targetPackage = 'src', dependsOn = []) {
	return { taskId, sliceId, status, targetPackage, dependsOn, pathPrefixes: ['src'] };
}

function plan(slices, tasks) {
	return { slices, tasks, integrationOrder: tasks.map(entry => entry.taskId) };
}

const pair = plan(
	[{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }],
	[task('first', 'behavior', 'completed'), task('second', 'behavior', 'completed', 'src', ['first'])],
);

test('@ac AC-05 @case AC-05.1 host runs one candidate pass and sandbox runs qualification then canonical on the full order', () => {
	assert.deepEqual(pinnedCandidatePasses(true), ['candidate']);
	assert.deepEqual(pinnedCandidatePasses(false), ['qualification', 'canonical']);
	assert.deepEqual(pinnedCandidateTasks(pair, 'behavior').map(entry => entry.taskId), ['first', 'second']);
});

test('@ac AC-05 @case AC-05.2 an earlier slice does not open either pass', () => {
	const open = plan(
		[pair.slices[0], { sliceId: 'later', kind: 'vertical', dependsOn: ['behavior'] }],
		[pair.tasks[0], task('second', 'behavior', 'pending', 'src', ['first']), task('later', 'later', 'pending', 'src', ['second'])],
	);
	assert.equal(pinnedCandidateTasks(open, 'behavior'), null);
	assert.equal(pinnedCandidateTasks(open, 'later'), null);
	assert.equal(afterSlicePass(open.tasks), 'continue');
});

test('@ac AC-05 @case AC-05.3 the runtime store records reconciliation only for the full order', () => {
	const fixture = makeFixture('pinned-multi-task-recon');
	try {
		fixture.runtime.initialize({ runId: fixture.runId, goal: 'Reconcile the finished plan' });
		const open = plan(pair.slices, [task('first', 'behavior', 'completed'), task('second', 'behavior', 'in_progress', 'src', ['first'])]);
		assert.equal(publishPinnedReconciliation(fixture.store, fixture.runId, open, 'first', TREE, new Date(), 'denied'), null);
		assert.equal(fixture.store.getLatestReconciliation(fixture.runId), null);
		const wrote = publishPinnedReconciliation(fixture.store, fixture.runId, pair, 'second', TREE, new Date('2026-12-31T00:00:00.000Z'), 'denied');
		assert.deepEqual(wrote, ['first', 'second']);
		const row = fixture.store.getLatestReconciliation(fixture.runId);
		assert.equal(row.status, 'RECONCILIATION_COMPLETED');
		assert.deepEqual(row.integrationOrder, ['first', 'second']);
		assert.equal(row.reconciledTreeSha, TREE);
		assert.equal(fixture.store.getRun(fixture.runId).state === 'READY_FOR_GIT_APPROVAL', false);
	} finally {
		fixture.close();
	}
});

test('@ac AC-05 @case AC-05.4 a one-task plan stores one reconciliation row and reaches readiness after review', async t => {
	const only = plan([{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }], [task('only', 'behavior', 'completed')]);
	assert.deepEqual(pinnedReconciliationOrder(only, 'only'), ['only']);
	const fixture = makeFixture('pinned-one-task-recon');
	try {
		fixture.runtime.initialize({ runId: fixture.runId, goal: 'Reconcile one task' });
		publishPinnedReconciliation(fixture.store, fixture.runId, only, 'only', TREE, new Date('2026-12-31T00:00:00.000Z'), 'denied');
		const row = fixture.store.getLatestReconciliation(fixture.runId);
		assert.deepEqual(row.integrationOrder, ['only']);
		assert.equal(row.status, 'RECONCILIATION_COMPLETED');
	} finally {
		fixture.close();
	}
	const calls = [];
	const command = { calls, assertPassEnv() {}, async run(input) { calls.push(input); return { exitCode: 0, stdout: '', stderr: '', timedOut: false }; } };
	const host = { command, sandbox: 0, async runner() { host.sandbox += 1; throw new Error('sandbox'); }, prepare(rootDir) {
		const file = path.join(rootDir, PROFILE);
		const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
		profile.verify = { argv: ['node', 'check', '{baseSha}'], coverage: profile.verify.coverage };
		fs.writeFileSync(file, JSON.stringify(profile));
	} };
	const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create, true));
	bindQualityFixture(input);
	input.capability = { ...input.capability, hostPreflight: { timeoutMs: 31_000, passEnv: [] } };
	await exercisePinnedCodexGraph(t, input, store, newPath, {
		qa: 'pass', acceptance: 'passed', host,
		probe: { after({ outcome, store: live, frozen }) {
			assert.equal(outcome.state, 'READY_FOR_GIT_APPROVAL', JSON.stringify(outcome.lastError ?? outcome.message));
			const stored = live.getLatestReconciliation(frozen.runId);
			assert.equal(stored.status, 'RECONCILIATION_COMPLETED');
			assert.equal(stored.integrationOrder.length, 1);
			assert.equal(host.sandbox, 0);
			const candidate = live.listEvents(frozen.runId).filter(event =>
				event.payload.mode === 'host' && event.payload.kind === 'pinned-canonical-preflight');
			assert.equal(candidate.length, 1);
			assert.equal(candidate[0].payload.status, 'OK');
		} },
	});
});

test('@ac AC-05 @case AC-05.5 a candidate failure names the last task and hydration receives every package', () => {
	assert.equal(pinnedCandidateFailureTask(['first', 'second', 'third']), 'third');
	const many = pinnedHydrationTarget(
		[{ targetPackage: 'pkg-a' }, { targetPackage: 'pkg-b' }, { targetPackage: 'pkg-a' }],
		['pkg-a'],
	);
	assert.equal(many.targetPackage, null);
	assert.deepEqual([...many.allowedPackages].sort(), ['pkg-a', 'pkg-b']);
	const one = pinnedHydrationTarget([{ targetPackage: 'pkg-a' }], ['other']);
	assert.equal(one.targetPackage, 'pkg-a');
	assert.deepEqual(one.allowedPackages, ['other']);
});

test('@ac AC-05 @case AC-05.6 the mixed plan replays all three tasks only after the vertical slice closes', () => {
	const slices = [
		{ sliceId: 'enable', kind: 'enabling', dependsOn: [] },
		{ sliceId: 'behavior', kind: 'vertical', dependsOn: ['enable'] },
	];
	const pending = plan(slices, [
		task('enable-task', 'enable', 'completed', 'src'),
		task('first', 'behavior', 'pending', 'pkg', ['enable-task']),
		task('second', 'behavior', 'pending', 'src', ['first']),
	]);
	assert.equal(pinnedCandidateTasks(pending, 'enable'), null);
	assert.equal(pinnedCandidateTasks(pending, 'behavior'), null);
	const closed = plan(slices, pending.tasks.map(entry => ({ ...entry, status: 'completed' })));
	assert.equal(pinnedCandidateTasks(closed, 'enable'), null);
	assert.deepEqual(pinnedCandidateTasks(closed, 'behavior').map(entry => entry.taskId), ['enable-task', 'first', 'second']);
	const enablingLast = plan(
		[{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }, { sliceId: 'enable', kind: 'enabling', dependsOn: ['behavior'] }],
		[task('first', 'behavior', 'completed'), task('enable-task', 'enable', 'completed', 'src', ['first'])],
	);
	assert.equal(pinnedCandidateTasks(enablingLast, 'behavior'), null);
	assert.deepEqual(pinnedCandidateTasks(enablingLast, 'enable').map(entry => entry.taskId), ['first', 'enable-task']);
	assert.equal(afterSlicePass(closed.tasks), 'preflight');
});

function twoSliceSegment({ authorizeTask, authorizeRecovery, bridge }, state, spec) {
	let recorded;
	const edit = async (url, token, target, content, expectedRevision) => {
		const reply = await fetch(url, {
			method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
				name: 'propose_edit', arguments: { expectedRevision, path: target, expectedBlob: null, content },
			} }),
		});
		return JSON.parse((await reply.json()).result.content[0].text).proposed;
	};
	return {
		async executeTaskSegment(request, signal) {
			const { lease, implementationBindingRef } = request;
			assert.equal(authorizeTask(state.registered, request), true);
			const { url, token } = await bridge.connect(lease, 2, signal);
			const initial = JSON.parse(/Initial candidate revision: (.+)/u.exec(request.prompt)[1]);
			const enabling = lease.taskId === 'enable-task';
			const first = await edit(url, token, enabling ? newPath : 'src/next.ts', enabling
				? 'export const graphCandidate = true;\n' : 'export const next = true;\n', initial);
			const proposed = enabling ? await edit(url, token, spec, citedCandidateTest, first) : first;
			assert.equal(proposed.sequence, enabling ? 2 : 1);
			const acknowledgement = await bridge.revokeAndDrain(lease, signal);
			recorded = {
				schemaVersion: '1.0.0', runId: lease.runId, taskId: lease.taskId, operationId: lease.operationId, attemptId: lease.attemptId,
				candidateRevision: lease.initialRevision, transport: 'cli-segment',
				requestedRouteId: state.registered.routeId, actualRouteId: state.registered.routeId,
				status: 'completed', reason: 'completed', synthetic: true, quiescent: true, financialHoldMicrousd: 0, reservationMicrousd: 60, startedAtMs: 1,
				identity: { canonicalVendor: 'openai', model: 'fixture-model', modelCoverage: 'complete' },
				usage: { kind: 'complete', estimateMicrousd: 10 },
				closure: { bridge: acknowledgement, processDigest: 'a'.repeat(64) },
			};
			assert.equal(authorizeRecovery(implementationBindingRef, lease.operationId), false);
			return { ...recorded, proposal: { kind: 'complete', summary: 'Updated fixture candidate.' } };
		},
		async inspectImplementationOperation(ref, id) {
			assert.equal(authorizeRecovery(ref, id), true);
			return recorded;
		},
	};
}

// The shared graph fixture binds evidence to tasks[0], so the first slice owns the case.
// Its QA pass returns to execution, and the later enabling slice starts the second segment.
test('@ac AC-05 @case AC-05.2 a two-slice graph starts both segments and does not open preflight', async t => {
	const { input, store } = setup(t, plan => {
		const [enable, vertical] = plan.tasks;
		const [obligation] = plan.evidenceObligations;
		const [adapter] = plan.adapterBindings;
		const spec = obligation.testCases[0].file;
		adapter.caseIdentity = 'case-file-criterion';
		adapter.packageRoot = 'src';
		adapter.commandSha256 = commandBindingHash(adapter.argv, adapter.executable.sha256, adapter.pins, [], commandScope(adapter));
		obligation.owner.id = enable.taskId;
		obligation.implementationPaths = [newPath];
		obligation.adapterBindingHash = sha256(adapter);
		enable.acceptanceCriteria = ['AC-01'];
		enable.implementation = declaration([create(newPath), create(spec)]);
		enable.authoredPaths = [newPath, spec];
		plan.slices.find(slice => slice.sliceId === 'enable').kind = 'vertical';
		plan.slices.find(slice => slice.sliceId === 'enable').acceptanceCriteria = ['AC-01'];
		plan.slices.find(slice => slice.sliceId === 'vertical').kind = 'enabling';
		plan.slices.find(slice => slice.sliceId === 'vertical').acceptanceCriteria = [];
		vertical.acceptanceCriteria = [];
		vertical.implementation = declaration([create('src/next.ts')]);
		vertical.authoredPaths = ['src/next.ts'];
		plan.evidenceObligations.push({
			...obligation, obligationId: 'slice-visible', caseId: 'AC-01.2',
			owner: { kind: 'slice', id: 'enable' }, testCases: [{ file: spec, caseKey: 'slice-visible' }],
		});
	});
	const spec = input.plan.evidenceObligations[0].testCases[0].file;
	bindQualityFixture(input);
	const state = { registered: undefined };
	await exercisePinnedCodexGraph(t, input, store, newPath, {
		acceptance: 'passed', qa: 'pass', preflight: { boundary() {}, async runner() { throw new Error('preflight opened'); } },
		rehearsal: { governor: () => ({
			registration: {
				assessImplementationRoute: input.assess,
				registerImplementationRun(binding) {
					state.registered = binding;
					return { runId: binding.runId, digest: sha256(binding) };
				},
			},
			createSegment: ports => twoSliceSegment(ports, state, spec),
		}) },
		probe: { after({ outcome, store: live, frozen, counts }) {
			assert.equal(outcome.state, 'EXECUTING_IMPLEMENTATION',
				`${outcome.message ?? ''} ${JSON.stringify(outcome.metadata ?? outcome.lastError ?? '')}`);
			assert.equal(counts().launched, 2);
			assert.deepEqual(live.getTaskPlan(frozen.runId).tasks.map(entry => entry.status), ['completed', 'completed']);
			const events = live.listEvents(frozen.runId);
			assert.equal(events.some(event => event.eventType === 'REVIEW_EVALUATED' &&
				event.payload.kind === 'pinned-slice-qa-outcome' && event.payload.status === 'PASS'), true);
			assert.equal(events.some(event => event.eventType === 'VERIFICATION_PREPARED' ||
				String(event.payload.kind ?? '').includes('preflight')), false);
			assert.equal(live.quality.listClosures(frozen.runId).some(record => record.binding.ownerId === 'enable'), true);
		} },
	});
});
