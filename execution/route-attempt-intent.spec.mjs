import assert from 'node:assert/strict';
import test from 'node:test';
import { MinimalExecutor } from './minimal-executor.ts';
import { loopInput, openLoop } from '../testing/minimal-executor-fixtures.ts';

test('records one engine attempt across governor operations and distinguishes repair entry on re-entry', async t => {
	const loop = openLoop({ label: 'route-intent' });
	t.after(() => loop.close());
	const records = [];
	const admissions = [];
	let remainingReads = 1;
	let denied = false;
	const executor = new MinimalExecutor({
		runtimeStore: { recordDiagnostic({ kind, payload }) { records.push({ kind, ...payload }); } },
		governor: {
			assertCanReserve() { if (denied) throw new Error('admission denied'); },
			async execute(request) {
				assert.equal(records.at(-1).operationId, request.operationId);
				assert.deepEqual(admissions, [records.at(-1).engineAttemptId]);
				return { output: { action: remainingReads-- > 0
					? { kind: 'tool_call', toolName: 'read_file', parameters: { path: 'note.txt' } }
					: { kind: 'complete' } } };
			},
		},
		artifactStore: loop.fixture.artifacts, roleRegistry: loop.fixture.registry, execCli: () => '',
	});
	const input = { ...loopInput(loop.worktreeDir), admitSourceAttempt: id => admissions.push(id) };
	assert.equal((await executor.execute(input)).status, 'completed');
	const initial = records.filter(record => record.kind === 'route.operation');
	assert.equal(initial.length, 2);
	assert.ok(initial[0].engineAttemptId);
	assert.equal(initial[0].engineAttemptId, initial[1].engineAttemptId);
	assert.notEqual(initial[0].operationId, initial[1].operationId);
	assert.equal(initial[0].entry, 'minimal-executor');
	denied = true;
	assert.equal((await executor.execute({ ...input, routeEntry: 'quality-correction',
		sourceAttemptId: () => 'quality:approved-iteration' })).status, 'failed');
	const repair = records.at(-2);
	assert.equal(repair.entry, 'quality-correction');
	assert.equal(repair.engineAttemptId, 'quality:approved-iteration');
	assert.equal(records.at(-1).kind, 'route.nondispatch');
	assert.equal(records.at(-1).operationId, repair.operationId);
	assert.equal(records.at(-1).reason, 'assessment-failed');
	assert.deepEqual(admissions, [initial[0].engineAttemptId]);
});
