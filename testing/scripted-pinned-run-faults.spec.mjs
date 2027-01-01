import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyPins } from '../host/command-evidence.ts';
import { createScriptedRun } from './scripted-pinned-run-fixture.mjs';

const intentIds = run => run.intents().map(entry => entry.governorOperationId);

/** @ac AC-05 interrupted and replayed QA at the checkpoint layer; pinned-layer resume is covered by the pinned-slice-qa specs */
test('@ac AC-05 @case AC-05.1 a fault after reserve leaves no open reservation and the retry requests its own stored id', async t => {
	let fail = true;
	const run = createScriptedRun(t, { slices: 2, beforeExecute() { if (fail) { fail = false; throw new Error('lost after reserve'); } } });
	await assert.rejects(run.runSlice('slice-1'), /lost after reserve/);
	assert.equal((await run.runSlice('slice-1')).status, 'PASS');
	assert.equal((await run.runSlice('slice-2')).status, 'PASS');
	assert.deepEqual(run.reservations().map(entry => entry.status), ['interrupted', 'consumed', 'consumed']);
	const ids = intentIds(run);
	assert.equal(new Set(ids).size, ids.length);
	for (const request of run.raw.slice(1)) assert.ok(ids.includes(request.operationId), request.operationId);
});

test('@ac AC-05 @case AC-05.2 @case AC-05.3 @case AC-05.4 replay after dispatch, receipt or closure is free and keeps the stored id', async t => {
	const run = createScriptedRun(t, { slices: 2 });
	await run.runSlice('slice-1');
	const snapshot = () => ({ raw: run.raw.length, ids: intentIds(run), reservations: run.reservations().length, counters: run.budget().counters });
	const before = snapshot();
	assert.notEqual((await run.runSlice('slice-1')).status, 'BUDGET_EXHAUSTED');
	assert.deepEqual(snapshot(), before);
	await run.runSlice('slice-2');
	assert.equal(run.closures.length, 2);
	assert.equal(intentIds(run).length, 2);
	assert.equal(run.raw.length, 2);
});

/** @ac AC-06 a pinned file changed after the base check is denied with the path named */
test('@ac AC-06 @case AC-06.1 a later edit of a pinned file denies with PINNED_FILE_MODIFIED naming the path', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scripted-pin-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const file = 'src/pinned.mjs';
	fs.mkdirSync(path.join(root, 'src'));
	fs.writeFileSync(path.join(root, file), 'export const pinned = 1;\n');
	const pins = [{ kind: 'file', path: file, sha256: '0'.repeat(64) }];
	assert.throws(() => verifyPins(root, pins), error => error.message === 'PINNED_FILE_MODIFIED' && JSON.stringify(error.detail).includes(file));
});

/** @ac AC-07 the review budget is cumulative across slices */
test('@ac AC-07 @case AC-07.1 @case AC-07.2 earlier slices consume the ceiling and slice 5 is denied; counters never reset per slice', async t => {
	const run = createScriptedRun(t, { slices: 5, maxLogicalDispatches: 4, maxPhysicalCalls: 4 });
	const ids = run.shape.sliceIds;
	for (const [index, sliceId] of ids.slice(0, 4).entries()) {
		assert.equal((await run.runSlice(sliceId)).status, 'PASS');
		assert.equal(run.budget().counters.logicalDispatches, index + 1);
		assert.equal(run.budget().counters.physicalCalls, index + 1);
	}
	const raw = run.raw.length;
	assert.equal((await run.runSlice(ids[4])).status, 'BUDGET_EXHAUSTED');
	assert.equal(run.raw.length, raw);
	assert.equal(run.closures.length, 4);
	assert.equal(run.budget().counters.logicalDispatches, 4);
});
