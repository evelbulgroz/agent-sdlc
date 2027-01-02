import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { persistNewTaskSegmentLease, revokeAndDrainTaskSegment } from '../persistence/task-segment-lease.ts';
import { createEvent } from '../policy/contracts.ts';
import { registerCliTaskFixture } from '../testing/registered-cli-bridge-fixture.mjs';
import { setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { executePinnedTaskSegment, SEGMENT_STOP_REASONS } from './task-segment-handoff.ts';

const MESSAGE = 'Governed task segment has no current, closed completion';
const noRunner = async () => assert.fail('No command requested by the fixture governor');
const named = reason => `PINNED_SEGMENT_${reason}`;

async function prepare(t, { apiTransport = false } = {}) {
	const { input, store } = setup(t);
	if (apiTransport) {
		input.approval.implementationTransport = 'api-call';
		input.capability.transport = 'api-call';
		const assess = input.assess;
		input.assess = request => ({ ...assess(request), transport: 'api-call' });
	}
	const fixture = await registerCliTaskFixture(t, input, store);
	const { active, runtime, binding, registered } = fixture;
	const run = (createGovernor, { override = {}, snapshot = active, on = fixture.store } = {}) =>
		executePinnedTaskSegment(runtime(on), snapshot, {
			...binding, ...override, createGovernor, signal: new AbortController().signal, checkRunner: noRunner,
		});
	return { ...fixture, run, registered, input };
}

// Code and message stay as before (AC-03.1) and the metadata holds only the reason (AC-04.1).
const reasonOnly = async (promise, reason) => assert.deepEqual(await reasonOf(promise), { reason: named(reason) }, reason);

const reasonOf = async promise => {
	const error = await promise.then(() => assert.fail('Expected rejection'), caught => caught);
	assert.equal(error.code, 'OPERATION_NOT_PERMITTED');
	assert.equal(error.message, MESSAGE);
	return { ...error.metadata };
};

// A governor that takes the authority, drains the bridge and reports a fully valid completed outcome; `change` edits the evidence.
function completing(registered, { change = (record, ack) => ({ record, ack }), drain = true, recorded = 'same', drainWith, rootDir } = {}) {
	return ({ bridge, authorizeTask }) => {
		let stored;
		return {
			async executeTaskSegment(request, signal) {
				assert.equal(authorizeTask(registered, request), true);
				const { lease } = request;
				let acknowledgement;
				if (drainWith) acknowledgement = drainWith(rootDir, lease);
				else if (drain) {
					await bridge.connect(lease, 1, signal);
					acknowledgement = await bridge.revokeAndDrain(lease, signal);
				}
				const base = {
					schemaVersion: '1.0.0', runId: lease.runId, taskId: lease.taskId, operationId: lease.operationId, attemptId: lease.attemptId,
					candidateRevision: lease.initialRevision, transport: 'cli-segment', requestedRouteId: registered.routeId,
					actualRouteId: registered.routeId, status: 'completed', reason: 'completed', synthetic: true, quiescent: true,
					financialHoldMicrousd: 0, reservationMicrousd: 60, startedAtMs: 1,
					identity: { canonicalVendor: 'openai', model: 'fixture-model', modelCoverage: 'complete' },
					usage: { kind: 'complete', estimateMicrousd: 10 },
					closure: { bridge: acknowledgement, processDigest: 'a'.repeat(64) },
				};
				const { record } = change(base, acknowledgement);
				stored = recorded === 'same' ? record : undefined;
				return { ...record, proposal: { kind: 'complete', summary: 'done' } };
			},
			inspectImplementationOperation: async () => stored,
		};
	};
}

test('@ac AC-01 @case AC-01.1 the reason union has unique names without the reserved ones', () => {
	assert.equal(new Set(SEGMENT_STOP_REASONS).size, SEGMENT_STOP_REASONS.length);
	for (const reserved of ['NOT_COMPLETED', 'DENIED', 'RECOVERED', 'RECOVERY_REQUIRED']) assert.equal(SEGMENT_STOP_REASONS.includes(reserved), false);
});

test('@ac AC-02 @case AC-02.1 a valid completed outcome is still accepted', async t => {
	const { run, registered } = await prepare(t);
	const result = await run(completing(registered));
	assert.equal(result.action.kind, 'complete');
});

test('@ac AC-02 @case AC-02.1 @ac AC-03 @case AC-03.1 @ac AC-04 @case AC-04.1 claim checks name the missing, foreign and stale claim', async t => {
	const { run, registered, active } = await prepare(t);
	const governor = completing(registered);
	await reasonOnly(run(governor, { override: { taskId: 'no-such-task' } }), 'CLAIM_MISSING');
	await reasonOnly(run(governor, { override: { attemptId: 'another-attempt' } }), 'CLAIM_ATTEMPT_MISMATCH');
	await reasonOnly(run(governor, { snapshot: { ...active, runtimeRevision: active.runtimeRevision + 1 } }), 'CLAIM_REVISION_STALE');
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 a replayed operation names itself', async t => {
	const { run, registered } = await prepare(t);
	await run(completing(registered));
	await reasonOnly(run(completing(registered)), 'OPERATION_REPLAYED');
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 a binding with another transport names itself', async t => {
	const { run, registered } = await prepare(t, { apiTransport: true });
	await reasonOnly(run(completing(registered)), 'TRANSPORT_NOT_CLI_SEGMENT');
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 bridge callbacks without authority name AUTHORITY_NOT_USED', async t => {
	for (const call of [(bridge, lease, signal) => bridge.connect(lease, 1, signal), (bridge, lease, signal) => bridge.revokeAndDrain(lease, signal)]) {
		const { run } = await prepare(t);
		const governor = ({ bridge }) => ({
			executeTaskSegment: (request, signal) => call(bridge, request.lease, signal),
			inspectImplementationOperation: async () => undefined,
		});
		await reasonOnly(run(governor), 'AUTHORITY_NOT_USED');
	}
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 a second intent event makes the bridge connect name INTENT_EVENT_MISMATCH', async t => {
	const { run, registered, store, active } = await prepare(t);
	const governor = ({ bridge, authorizeTask }) => ({
		async executeTaskSegment(request, signal) {
			assert.equal(authorizeTask(registered, request), true);
			store.appendEvent(createEvent({
				runId: active.runId, runtimeRevision: active.runtimeRevision, eventType: 'MODEL_OPERATION_REQUESTED',
				causalId: `registered-segment:${request.lease.operationId}`, input: { other: true }, payload: { other: true }, now: new Date(),
			}));
			return bridge.connect(request.lease, 1, signal);
		},
		inspectImplementationOperation: async () => undefined,
	});
	await reasonOnly(run(governor), 'INTENT_EVENT_MISMATCH');
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 a host policy edited after authorization makes the bridge connect name BASIS_SCOPE_CHANGED', async t => {
	const { run, registered, input } = await prepare(t);
	const profilePath = path.join(input.rootDir, '.agents', 'sdlc-host.json');
	const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	const governor = ({ bridge, authorizeTask }) => ({
		async executeTaskSegment(request, signal) {
			assert.equal(authorizeTask(registered, request), true);
			fs.writeFileSync(profilePath, JSON.stringify({ ...profile, policy: { ...profile.policy, secretPaths: ['secrets/new-scope.txt'] } }));
			return bridge.connect(request.lease, 1, signal);
		},
		inspectImplementationOperation: async () => undefined,
	});
	await reasonOnly(run(governor), 'BASIS_SCOPE_CHANGED');
});

test('@ac AC-02 @case AC-02.1 @ac AC-04 @case AC-04.1 each outcome and lease check names its own reason', async t => {
	const replaced = (rootDir, lease) => {
		revokeAndDrainTaskSegment(rootDir, lease, () => ({ sequence: 1, revision: lease.initialRevision }));
		const next = { ...lease, taskId: 'other-task', attemptId: 'other-attempt' };
		persistNewTaskSegmentLease(rootDir, next, () => {});
		return revokeAndDrainTaskSegment(rootDir, next, () => ({ sequence: 1, revision: next.initialRevision }));
	};
	const cases = [
		['EVIDENCE_MISMATCH', () => ({ recorded: 'none' })],
		['EVIDENCE_MISMATCH', () => ({ change: record => ({ record: { ...record, status: 'completed', reason: 'other' } }) })],
		['SEGMENT_IDENTITY_MISMATCH', () => ({ change: record => ({ record: { ...record, taskId: 'other-task' } }) })],
		['CANDIDATE_REVISION_STALE', () => ({ change: record => ({ record: { ...record, candidateRevision: 'f'.repeat(64) } }) })],
		['ROUTE_MISMATCH', () => ({ change: record => ({ record: { ...record, actualRouteId: 'other-route' } }) })],
		['USAGE_INVALID', () => ({ change: record => ({ record: { ...record, financialHoldMicrousd: 1 } }) })],
		['CLOSURE_INVALID', () => ({ change: record => ({ record: { ...record, quiescent: false } }) })],
		['LEASE_NOT_DRAINED', () => ({ drain: false })],
		['LEASE_DIGEST_MISMATCH', rootDir => ({ rootDir, drainWith: replaced, change: (record, ack) => ({ record: { ...record, closure: { ...record.closure, bridge: ack } } }) })],
		['ACKNOWLEDGEMENT_MISMATCH', () => ({ change: (record, ack) => ({
			record: { ...record, closure: { ...record.closure, bridge: { ...ack, fenceSequence: ack.fenceSequence + 1 } } },
		}) })],
		['FINAL_REVISION_MISMATCH', rootDir => ({ rootDir, change: (record, ack) => ({ record: { ...record, closure: { ...record.closure, bridge: ack } } }),
			drainWith: (root, lease) => revokeAndDrainTaskSegment(root, lease, () => ({ sequence: 1, revision: 'b'.repeat(64) })) }) ],
		['FENCE_SEQUENCE_MISMATCH', rootDir => ({ rootDir, change: (record, ack) => ({ record: { ...record, closure: { ...record.closure, bridge: ack } } }),
			drainWith: (root, lease) => revokeAndDrainTaskSegment(root, lease, () => ({ sequence: 1, revision: lease.initialRevision })) }) ],
	];
	for (const [reason, options] of cases) {
		const { run, registered, input } = await prepare(t);
		await reasonOnly(run(completing(registered, options(input.rootDir))), reason);
	}
});
