import assert from 'node:assert/strict';
import test from 'node:test';
import { setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { deliverPinnedTaskSequence } from './pinned-task-sequence.ts';
import { qualifyFrozenImplementationRoute } from './qualify-frozen-route.ts';

const BASE = 'a'.repeat(40);
const REPLAY = 'b'.repeat(40);

function planOf(tasks) {
	return {
		tasks,
		slices: [{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }],
		integrationOrder: tasks.map(task => task.taskId),
	};
}

function twoTasks() {
	return planOf([
		{ taskId: 'first', sliceId: 'behavior', dependsOn: [] },
		{ taskId: 'second', sliceId: 'behavior', dependsOn: ['first'] },
	]);
}

/** The second task's check is red on the approved base and green on the predecessor replay. */
function commandExit(taskId, tree) {
	return taskId === 'second' && tree === BASE ? 1 : 0;
}

function script(options = {}) {
	const calls = [];
	const receipts = [];
	const discharged = [];
	const selected = new Set(options.selected ?? []);
	const base = options.base ?? BASE;
	const current = { run: options.runId ?? 'run-a', base };
	const input = {
		plan: options.plan ?? twoTasks(),
		state: options.state ?? 'EXECUTING_IMPLEMENTATION',
		current,
		selected: taskId => selected.has(taskId),
		phase: () => options.phase ?? 'fresh',
		parentTree: step => {
			calls.push(['tree', step.taskId]);
			return step.firstSegment ? base : (options.replay ?? REPLAY);
		},
		admit: async (step, tree) => { calls.push(['admit', step.taskId, tree]); },
		baseline: async (step, tree) => {
			const code = options.red === step.taskId ? 1 : commandExit(step.taskId, tree);
			calls.push(['baseline', step.taskId, tree, code, receipts.length, discharged.length]);
			if (code !== 0) throw Object.assign(new Error('baseline red'), { code: 'TASK_EXECUTION_FAILED' });
		},
		hostPreflight: async () => {
			calls.push(['host']);
			return options.host ?? 'continue';
		},
		fail: async (step, error) => {
			calls.push(['fail', step.taskId, error.code]);
			return { ...current, failed: step.taskId };
		},
		run: async step => {
			calls.push(['run', step.taskId, step.inputTree]);
			if (options.runResult) return options.runResult(step);
			receipts.push({ taskId: step.taskId, tree: step.inputTree });
			selected.add(step.taskId);
			return { selected: true, handoff: false, snapshot: current };
		},
		settle: async () => { throw new Error('settle was not part of this sequence'); },
	};
	return { calls, receipts, discharged, selected, go: () => deliverPinnedTaskSequence(input) };
}

function ofKind(calls, kind) {
	return calls.filter(call => call[0] === kind);
}

test('@ac AC-03 @case AC-03.1 the first baseline runs on the approved base and stores no receipt', async () => {
	const run = script();
	await run.go();
	const [baseline] = ofKind(run.calls, 'baseline');
	assert.deepEqual(baseline, ['baseline', 'first', BASE, 0, 0, 0]);
	assert.equal(run.discharged.length, 0);
	assert.deepEqual(run.receipts.map(receipt => receipt.taskId), ['first', 'second']);
	assert.ok(run.calls.findIndex(call => call[0] === 'baseline') < run.calls.findIndex(call => call[0] === 'run'));
});

test('@ac AC-03 @case AC-03.2 the second baseline runs on the replay and may be red on the base', async () => {
	assert.equal(commandExit('second', BASE), 1);
	assert.equal(commandExit('second', REPLAY), 0);
	const run = script();
	await run.go();
	const baselines = ofKind(run.calls, 'baseline');
	assert.deepEqual(baselines[1], ['baseline', 'second', REPLAY, 0, 1, 0]);
	const runs = ofKind(run.calls, 'run');
	assert.deepEqual(runs.map(call => [call[1], call[2]]), [['first', BASE], ['second', REPLAY]]);
	assert.deepEqual(ofKind(run.calls, 'admit').map(call => call[1]), ['first', 'second']);
	assert.ok(run.calls.lastIndexOf(baselines[1]) < run.calls.findIndex(call => call[1] === 'second' && call[0] === 'run'));
});

test('@ac AC-03 @case AC-03.3 a red baseline on the inherited tree starts no repair and no later segment', async () => {
	const run = script({ red: 'first' });
	const snapshot = await run.go();
	assert.equal(snapshot.failed, 'first');
	assert.deepEqual(ofKind(run.calls, 'fail'), [['fail', 'first', 'TASK_EXECUTION_FAILED']]);
	assert.deepEqual(ofKind(run.calls, 'run'), []);
	assert.deepEqual(ofKind(run.calls, 'host'), []);
	assert.deepEqual(ofKind(run.calls, 'admit').map(call => call[1]), ['first']);
	assert.equal(run.selected.size, 0);
	assert.equal(run.receipts.length, 0);
});

test('@ac AC-03 @case AC-03.4 base host preflight runs only before the first segment', async () => {
	const walked = script();
	await walked.go();
	assert.equal(ofKind(walked.calls, 'host').length, 1);
	const hostAt = walked.calls.findIndex(call => call[0] === 'host');
	const firstRun = walked.calls.findIndex(call => call[0] === 'run');
	const secondBaseline = walked.calls.findIndex(call => call[0] === 'baseline' && call[1] === 'second');
	assert.ok(hostAt < firstRun);
	assert.ok(hostAt < secondBaseline);

	const stopped = script({ host: 'stop' });
	const snapshot = await stopped.go();
	assert.equal(snapshot.run, 'run-a');
	assert.deepEqual(ofKind(stopped.calls, 'run'), []);
	assert.deepEqual(ofKind(stopped.calls, 'admit').map(call => call[1]), ['first']);
	assert.equal(ofKind(stopped.calls, 'host').length, 1);
});

test('@ac AC-03 @case AC-03.5 a one-segment governor denies a two-task plan before any segment', t => {
	const { input, assessment } = setup(t);
	let segments = 0;
	assert.throws(() => qualifyFrozenImplementationRoute({
		...input,
		assess: () => ({ ...assessment, limits: { ...assessment.limits, runMaxSegments: 1 } }),
	}), error => error.metadata?.reason === 'PLAN_EXCEEDS_SEGMENT_LIMIT');
	assert.equal(segments, 0);
});

test('@ac AC-03 @case AC-03.6 an unselected segment and a recovered segment start no later task', async () => {
	const admitted = script({
		runResult: () => ({ selected: false, handoff: false, snapshot: { run: 'admitted' } }),
	});
	await admitted.go();
	assert.deepEqual(ofKind(admitted.calls, 'run').map(call => call[1]), ['first']);
	assert.deepEqual(ofKind(admitted.calls, 'admit').map(call => call[1]), ['first']);
	assert.equal(admitted.receipts.length, 0);

	const recovered = script({
		phase: 'recover',
		runResult: () => { throw Object.assign(new Error('promoted nothing'), { reason: 'PINNED_SEGMENT_RECOVERED' }); },
	});
	await assert.rejects(recovered.go, error => error.reason === 'PINNED_SEGMENT_RECOVERED');
	assert.deepEqual(recovered.calls.map(call => call[0]), ['tree', 'run']);
	assert.equal(ofKind(recovered.calls, 'run')[0][1], 'first');
});

test('@ac AC-03 @case AC-03.7 a failed run does not resume and a new run starts from its own base', async () => {
	const failed = script({ state: 'FAILED', selected: ['first'], runId: 'failed-run' });
	assert.equal(await failed.go(), null);
	assert.deepEqual(failed.calls, []);
	assert.equal(failed.selected.has('first'), true);

	const only = script({ plan: planOf([{ taskId: 'only', sliceId: 'behavior', dependsOn: [] }]) });
	await only.go();
	assert.deepEqual(ofKind(only.calls, 'run').map(call => [call[1], call[2]]), [['only', BASE]]);
	assert.equal(ofKind(only.calls, 'baseline').length, 1);

	const ownBase = 'c'.repeat(40);
	const fresh = script({ base: ownBase, runId: 'new-run' });
	await fresh.go();
	assert.deepEqual(ofKind(fresh.calls, 'baseline')[0], ['baseline', 'first', ownBase, 0, 0, 0]);
	assert.equal(fresh.selected.has('second'), true);
	assert.equal(failed.selected.has('second'), false);
});

test('a dependent first task starts no segment', async () => {
	const blocked = script({
		plan: planOf([
			{ taskId: 'first', sliceId: 'behavior', dependsOn: ['second'] },
			{ taskId: 'second', sliceId: 'behavior', dependsOn: [] },
		]),
	});
	await assert.rejects(blocked.go, error => error.metadata?.reason === 'PINNED_FIRST_TASK_REQUIRED');
	assert.deepEqual(blocked.calls, []);
});
