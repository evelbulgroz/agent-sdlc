import assert from 'node:assert/strict';
import test from 'node:test';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { registerCliTaskFixture } from '../testing/registered-cli-bridge-fixture.mjs';
import { setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { executePinnedTaskSegment } from './task-segment-handoff.ts';
import { recoverPinnedTaskSegment } from './task-segment-recovery.ts';

const MESSAGE = 'Governed task segment has no current, closed completion';
const noRunner = async () => assert.fail('No command requested by the fixture governor');

async function prepare(t) {
	const { input, store } = setup(t);
	const fixture = await registerCliTaskFixture(t, input, store);
	const { active, runtime, binding, registered } = fixture;
	const run = (createGovernor, store = fixture.store) => executePinnedTaskSegment(runtime(store), active, {
		...binding, createGovernor, signal: new AbortController().signal, checkRunner: noRunner,
	});
	const outcomeGovernor = (build, { use = true } = {}) => ({ authorizeTask }) => ({
		async executeTaskSegment(request) {
			if (use) assert.equal(authorizeTask(registered, request), true);
			return build(request);
		},
		inspectImplementationOperation: async () => undefined,
	});
	return { ...fixture, run, outcomeGovernor, input };
}

const metadataOf = async promise => {
	const error = await promise.then(() => assert.fail('Expected rejection'), caught => caught);
	assert.equal(error.code, 'OPERATION_NOT_PERMITTED');
	assert.equal(error.message, MESSAGE);
	return error.metadata;
};

test('@ac AC-01 @case AC-01.1 @case AC-01.2 a failed segment names its outcome', async t => {
	const { run, outcomeGovernor } = await prepare(t);
	const metadata = await metadataOf(run(outcomeGovernor(() => ({ status: 'failed', reason: 'transport' }))));
	assert.deepEqual({ ...metadata }, {
		reason: 'PINNED_SEGMENT_NOT_COMPLETED', segmentStatus: 'failed', segmentReason: 'transport', segmentTerminal: null,
	});
});

test('@ac AC-02 @case AC-02.1 a denied segment names its outcome', async t => {
	const { run, outcomeGovernor } = await prepare(t);
	const metadata = await metadataOf(run(outcomeGovernor(
		() => ({ status: 'denied', reason: 'segment-quota', terminal: true }), { use: false })));
	assert.equal(metadata.reason, 'PINNED_SEGMENT_NOT_COMPLETED');
	assert.equal(metadata.segmentStatus, 'denied');
	assert.equal(metadata.segmentReason, 'segment-quota');
	assert.equal(metadata.segmentTerminal, true);
});

test('@ac AC-02 @case AC-02.2 a rejected segment is reported although authority was not used', async t => {
	const { run, outcomeGovernor } = await prepare(t);
	const metadata = await metadataOf(run(outcomeGovernor(
		() => ({ status: 'rejected', reason: 'implementation-authority' }), { use: false })));
	assert.equal(metadata.segmentStatus, 'rejected');
	assert.equal(metadata.segmentReason, 'implementation-authority');
});

test('@ac AC-03 @case AC-03.1 a long reason is cut to 200 characters', async t => {
	const { run, outcomeGovernor } = await prepare(t);
	const metadata = await metadataOf(run(outcomeGovernor(() => ({ status: 'failed', reason: 'x'.repeat(500) }))));
	assert.equal(metadata.segmentReason, 'x'.repeat(200));
});

test('@ac AC-03 @case AC-03.2 a null reason gives null metadata', async t => {
	const { run, outcomeGovernor } = await prepare(t);
	const metadata = await metadataOf(run(outcomeGovernor(() => ({ status: 'held', reason: null }))));
	assert.equal(metadata.segmentReason, null);
});

test('@ac AC-04 @case AC-04.1 @case AC-04.2 completed outcomes that break integrity name only their reason', async t => {
	for (const [use, build, reason] of [
		[false, () => ({ status: 'completed', proposal: {} }), 'PINNED_SEGMENT_AUTHORITY_NOT_USED'],
		[true, () => ({ status: 'completed' }), 'PINNED_SEGMENT_PROPOSAL_MISSING'],
	]) {
		const { run, outcomeGovernor } = await prepare(t);
		assert.deepEqual({ ...await metadataOf(run(outcomeGovernor(build, { use }))) }, { reason });
	}
});

test('@ac AC-04 @case AC-04.3 a differing recorded evidence hash names its reason', async t => {
	const { run, active, registered } = await prepare(t);
	const createGovernor = ({ authorizeTask }) => ({
		async executeTaskSegment(request) {
			assert.equal(authorizeTask(registered, request), true);
			return { status: 'completed', reason: 'completed', proposal: { kind: 'complete', summary: 'done' }, runId: active.runId };
		},
		inspectImplementationOperation: async () => ({ status: 'completed', reason: 'different' }),
	});
	assert.deepEqual({ ...await metadataOf(run(createGovernor)) }, { reason: 'PINNED_SEGMENT_EVIDENCE_MISMATCH' });
});

async function lose(t) {
	const prepared = await prepare(t);
	const { run, registered, active, input } = prepared;
	await assert.rejects(run(({ authorizeTask }) => ({
		async executeTaskSegment(request) {
			assert.equal(authorizeTask(registered, request), true);
			throw new Error('lost handoff');
		},
		inspectImplementationOperation: async () => undefined,
	})), /lost handoff/);
	const { lease } = readTaskSegmentLease(input.rootDir, active.runId);
	return { ...prepared, lease };
}

test('@ac AC-05 @case AC-05.1 @case AC-05.2 @case AC-05.3 recovery names a recorded denial only for its operation', async t => {
	const { runtime, store, active, lease, registered } = await lose(t);
	let recovered = 0;
	const recover = async inspected => {
		const before = store.listEvents(active.runId).length;
		const createGovernor = ({ authorizeRecovery }) => ({
			async inspectImplementationOperation(ref, id) {
				assert.equal(authorizeRecovery(ref, id), true);
				return inspected;
			},
			recoverImplementationOperation: async () => { recovered += 1; },
		});
		const error = await recoverPinnedTaskSegment(runtime(store), active, lease, createGovernor, new AbortController().signal)
			.then(() => assert.fail('Expected rejection'), caught => caught);
		assert.equal(error.code, 'OPERATION_NOT_PERMITTED');
		assert.equal(error.message, 'Pinned segment recovery is not proven');
		assert.equal(error.metadata.reason, 'PINNED_SEGMENT_RECOVERY_REQUIRED');
		assert.equal(store.listEvents(active.runId).length, before);
		return error.metadata;
	};
	const denial = { status: 'denied', reason: 'segment-quota', terminal: true, runId: active.runId, operationId: lease.operationId };
	const named = await recover(denial);
	assert.deepEqual([named.segmentStatus, named.segmentReason, named.segmentTerminal], ['denied', 'segment-quota', true]);
	assert.equal('segmentStatus' in await recover(undefined), false);
	assert.equal('segmentStatus' in await recover({ ...denial, operationId: 'other' }), false);
	assert.equal(recovered, 0);
	assert.ok(registered);
});
