import assert from 'node:assert/strict';
import test from 'node:test';
import { computeContinuation } from '../cli/continuation.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { sha256 } from '../policy/contracts.ts';
import { fakePinnedShellSegment } from '../testing/fake-pinned-shell-segment.mjs';
import { newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';

const passing = { exitCode: 0, output: '' };
const quota = { status: 'denied', reason: 'segment-quota', terminal: true };

// The probe hands the first graph pass to `check`; `segment` and `assess` stand in for the governor.
async function exercise(t, { segment, assess, check }) {
	const { input, store } = setup(t);
	const state = { registrations: 0, registered: undefined, calls: [] };
	const governor = () => ({
		registration: {
			assessImplementationRoute: request => assess?.(state, input, request) ?? input.assess(request),
			registerImplementationRun(binding) {
				state.registrations += 1;
				state.registered = binding;
				return { runId: binding.runId, digest: sha256(binding) };
			},
		},
		createSegment: ports => segment(ports, state, input),
	});
	const probe = {
		run(kind) { state.calls.push(kind); return passing; },
		after: args => check({ ...args, t, state, input }),
	};
	await exercisePinnedCodexGraph(t, input, store, newPath, { probe, rehearsal: { governor } });
}

const denial = outcome => (ports, state) => ({
	async executeTaskSegment() { state.dispatched = (state.dispatched ?? 0) + 1; return outcome; },
	inspectImplementationOperation: async () => undefined,
});

function assertDenied({ outcome, store, frozen }, reason, terminal, message = 'Governed task segment has no current, closed completion') {
	assert.equal(outcome.state, 'FAILED', outcome.message ?? JSON.stringify(outcome));
	const run = store.getRun(frozen.runId);
	assert.equal(run.state, 'FAILED');
	assert.equal(run.lastError.code, 'OPERATION_NOT_PERMITTED');
	assert.equal(run.lastError.message, message);
	const { metadata } = run.lastError;
	assert.deepEqual([metadata.reason, metadata.segmentStatus, metadata.segmentReason, metadata.segmentTerminal],
		['PINNED_SEGMENT_DENIED', 'denied', reason, terminal]);
	assert.equal(typeof metadata.taskId, 'string');
	return run;
}

test('@ac AC-01 @case AC-01.1 @case AC-01.3 a terminal quota denial fails the run and halts', async t => {
	await exercise(t, {
		segment: denial(quota),
		check(args) {
			const run = assertDenied(args, 'segment-quota', true);
			assert.equal(args.state.dispatched, 1);
			assert.deepEqual(computeContinuation(run), { action: 'stop', reason: 'HALTED' });
		},
	});
});

test('@ac AC-01 @case AC-01.2 a non-terminal busy denial also fails the run', async t => {
	await exercise(t, {
		segment: denial({ status: 'denied', reason: 'segment-busy', terminal: false }),
		check(args) {
			assertDenied(args, 'segment-busy', false);
			assert.equal(args.state.dispatched, 1);
		},
	});
});

test('@ac AC-02 @case AC-02.1 @case AC-02.2 a run stuck on a recorded denial fails on its next pass', async t => {
	let recovered = 0;
	let inspected;
	await exercise(t, {
		segment: ({ authorizeTask, authorizeRecovery }, state) => ({
			async executeTaskSegment(request) {
				state.dispatched = (state.dispatched ?? 0) + 1;
				assert.equal(authorizeTask(state.registered, request), true);
				throw new Error('injected loss after the denial was recorded');
			},
			async inspectImplementationOperation(ref, id) {
				assert.equal(authorizeRecovery(ref, id), true);
				return inspected;
			},
			async recoverImplementationOperation() { recovered += 1; },
		}),
		async check({ t, outcome, store, frozen, runtime, db, state, input }) {
			assert.match(String(outcome.message), /injected loss after the denial was recorded/);
			const { lease } = readTaskSegmentLease(input.rootDir, frozen.runId);
			inspected = { ...quota, runId: frozen.runId, operationId: lease.operationId };
			const reopened = new RuntimeStore(db);
			t.after(() => reopened.close());
			const next = await runtime(reopened).startExternalTransition(store.getRun(frozen.runId));
			assertDenied({ outcome: next, store: reopened, frozen }, 'segment-quota', true, 'Pinned segment recovery is not proven');
			assert.equal(state.dispatched, 1);
			assert.equal(recovered, 0);
		},
	});
});

test('@ac AC-03 @case AC-03.1 a failed segment outcome still throws and leaves the run state alone', async t => {
	await exercise(t, {
		segment: denial({ status: 'failed', reason: 'transport' }),
		check({ outcome, store, frozen }) {
			assert.equal(outcome.metadata?.reason, 'PINNED_SEGMENT_NOT_COMPLETED');
			assert.equal(store.getRun(frozen.runId).state, 'EXECUTING_IMPLEMENTATION');
		},
	});
});

test('@ac AC-05 @case AC-05.1 @case AC-05.2 a used-up quota stops before registration and the run then continues', async t => {
	let exhausted = true;
	await exercise(t, {
		assess: (state, input, request) => exhausted ? { ...input.assess(request), eligible: false, reason: 'segment-quota' } : undefined,
		segment: (ports, state, input) => fakePinnedShellSegment(ports, { registered: state.registered, file: newPath, interrupted: false, input }),
		async check({ t, outcome, store, frozen, runtime, db, state, input }) {
			assert.equal(outcome.metadata?.reason, 'GOVERNOR_ROUTE_NOT_ELIGIBLE', outcome.message);
			assert.equal(outcome.metadata?.governorReason, 'segment-quota');
			assert.deepEqual([state.registrations, state.calls, readTaskSegmentLease(input.rootDir, frozen.runId)], [0, [], null]);
			exhausted = false;
			const reopened = new RuntimeStore(db);
			t.after(() => reopened.close());
			const next = await runtime(reopened).startExternalTransition(store.getRun(frozen.runId));
			assert.equal(next.state, 'EXECUTING_IMPLEMENTATION', next.message);
			assert.equal(state.registrations, 1);
			assert.equal(readTaskSegmentLease(input.rootDir, frozen.runId).status, 'drained');
		},
	});
});
