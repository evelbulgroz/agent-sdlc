import assert from 'node:assert/strict';
import test from 'node:test';
import {
	afterSlicePass, ownSliceTasks, readySliceClosure, sliceCheckpointKind, sliceObligations,
} from './pinned-slice-membership.ts';

function task(taskId, sliceId, status, dependsOn = []) {
	return { taskId, sliceId, status, dependsOn, pathPrefixes: ['src'] };
}

function plan(slices, tasks) {
	return { slices, tasks, integrationOrder: tasks.map(entry => entry.taskId) };
}

const vertical = plan(
	[{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }],
	[task('first', 'behavior', 'completed'), task('second', 'behavior', 'pending', ['first'])],
);

test('@ac AC-04 @case AC-04.1 the second selection is the first closure and it replays both tasks', () => {
	assert.equal(readySliceClosure(vertical, 'behavior', 'first'), null);
	const both = plan(vertical.slices, [
		task('first', 'behavior', 'completed'),
		task('second', 'behavior', 'completed', ['first']),
	]);
	assert.deepEqual(readySliceClosure(both, 'behavior', 'second').map(entry => entry.taskId), ['first', 'second']);
	assert.equal(readySliceClosure(both, 'behavior', 'first'), null);
});

test('@ac AC-04 @case AC-04.2 slice review lists only that slice and a later slice does not open preflight', () => {
	const obligations = [
		{ obligationId: 'own-task', owner: { kind: 'task', id: 'first' } },
		{ obligationId: 'own-slice', owner: { kind: 'slice', id: 'behavior' } },
		{ obligationId: 'later-task', owner: { kind: 'task', id: 'later' } },
		{ obligationId: 'earlier-task', owner: { kind: 'task', id: 'enable-task' } },
	];
	assert.deepEqual(sliceObligations(vertical, 'behavior', obligations).map(entry => entry.obligationId),
		['own-task', 'own-slice']);
	const pending = plan(
		[...vertical.slices, { sliceId: 'later', kind: 'vertical', dependsOn: ['behavior'] }],
		[...vertical.tasks, task('later', 'later', 'pending', ['second'])],
	);
	assert.equal(afterSlicePass(pending.tasks), 'continue');
});

test('@ac AC-04 @case AC-04.3 an enabling slice verifies without opening preflight', () => {
	const enabling = plan(
		[{ sliceId: 'enable', kind: 'enabling', dependsOn: [] }],
		[task('enable-task', 'enable', 'completed')],
	);
	assert.deepEqual(readySliceClosure(enabling, 'enable', 'enable-task').map(entry => entry.taskId), ['enable-task']);
	assert.equal(sliceCheckpointKind('enabling'), 'enabling');
	assert.equal(sliceCheckpointKind('vertical'), 'slice');
});

test('@ac AC-04 @case AC-04.4 a one-task slice closes when that task is selected', () => {
	const only = plan([{ sliceId: 'behavior', kind: 'vertical', dependsOn: [] }], [task('only', 'behavior', 'completed')]);
	assert.deepEqual(ownSliceTasks(only, 'behavior').map(entry => entry.taskId), ['only']);
	assert.deepEqual(readySliceClosure(only, 'behavior', 'only').map(entry => entry.taskId), ['only']);
	assert.equal(afterSlicePass(only.tasks), 'preflight');
});

test('@ac AC-04 @case AC-04.5 an enabling slice closes before a two-task vertical slice is reviewed', () => {
	const slices = [
		{ sliceId: 'enable', kind: 'enabling', dependsOn: [] },
		{ sliceId: 'behavior', kind: 'vertical', dependsOn: ['enable'] },
	];
	const tasks = [
		task('enable-task', 'enable', 'completed'),
		task('first', 'behavior', 'pending', ['enable-task']),
		task('second', 'behavior', 'pending', ['first']),
	];
	const opened = plan(slices, tasks);
	assert.deepEqual(readySliceClosure(opened, 'enable', 'enable-task').map(entry => entry.taskId), ['enable-task']);
	assert.equal(readySliceClosure(opened, 'behavior', 'first'), null);
	const oneVertical = plan(slices, [
		tasks[0], task('first', 'behavior', 'completed', ['enable-task']), tasks[2],
	]);
	assert.equal(readySliceClosure(oneVertical, 'behavior', 'first'), null);
	const closed = plan(slices, [
		tasks[0],
		task('first', 'behavior', 'completed', ['enable-task']),
		task('second', 'behavior', 'completed', ['first']),
	]);
	assert.deepEqual(readySliceClosure(closed, 'behavior', 'second').map(entry => entry.taskId),
		['enable-task', 'first', 'second']);
	assert.equal(afterSlicePass(oneVertical.tasks), 'continue');
	assert.equal(afterSlicePass(closed.tasks), 'preflight');
});
