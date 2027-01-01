import assert from 'node:assert/strict';
import test from 'node:test';
import { qaCheckpointAttemptKey } from '../review/critic-budget.ts';
import { buildCriticOperationId, computeScopeDigest } from '../review/critic-review.ts';
import { candidateReceiptHashes } from '../workflow/pinned-preflight-source.ts';
import { checkFinalObligationEvidence } from '../workflow/final-obligation-evidence.ts';
import { createScriptedRun } from './scripted-pinned-run-fixture.mjs';

const expectedId = (run, sliceId, generation) => buildCriticOperationId({
	runId: run.runId, phase: 'qa', generation,
	scopeDigest: computeScopeDigest(qaCheckpointAttemptKey({
		approvedSpecHash: 'a'.repeat(64), taskPlanHash: 'b'.repeat(64),
		treeSha: String(run.shape.sliceIds.indexOf(sliceId) + 1).padStart(40, 'd'), sliceId, checkpointKind: 'slice' })),
});

async function runAll(run) {
	for (const sliceId of run.shape.sliceIds) assert.equal((await run.runSlice(sliceId)).status, 'PASS');
}

function coverage(run) {
	const closures = run.closures;
	const runtime = { runtimeStore: { quality: { listClosures: () => closures } } };
	const last = closures.at(-1);
	const draft = { acceptanceCriteria: run.shape.acceptanceCriteria };
	const failures = receiptHashes => checkFinalObligationEvidence({
		acceptanceCriteria: draft.acceptanceCriteria, obligations: run.shape.obligations,
		receipts: receiptHashes.map(hash => run.store.quality.getReceiptByHash(run.runId, hash)),
	});
	return { union: candidateReceiptHashes(runtime, run.runId, { closure: last }), last, failures };
}

/** @ac AC-01 the stored intent and the raw request carry the id built for the same generation */
test('@ac AC-01 @case AC-01.1 @case AC-01.2 each slice requests the id it reserved, and generations increase', async t => {
	const run = createScriptedRun(t, { slices: 2 });
	const seen = [];
	for (const [index, sliceId] of run.shape.sliceIds.entries()) {
		const before = run.raw.length;
		assert.equal((await run.runSlice(sliceId)).status, 'PASS');
		assert.equal(run.raw.length, before + 1);
		const { operationId } = run.raw[before];
		const intent = run.intents().find(entry => entry.governorOperationId === operationId);
		assert.ok(intent, `slice ${index + 1}: no stored dispatch intent for the requested id`);
		assert.equal(intent.governorOperationId, expectedId(run, sliceId, index));
		assert.equal(operationId, expectedId(run, sliceId, index));
		seen.push(Number(/:g(\d+)$/.exec(operationId)[1]));
	}
	assert.ok(seen[1] > seen[0]);
});

/** @ac AC-02 receipts partitioned by slice must union; the last closure alone cannot discharge every obligation */
test('@ac AC-02 @case AC-02.1 @case AC-02.2 five accepted slices discharge coverage only through the union', async t => {
	const run = createScriptedRun(t, { slices: 5, receiptsPerSlice: 2 });
	await runAll(run);
	const { union, last, failures } = coverage(run);
	assert.equal(union.length, 10);
	assert.deepEqual(failures(union), []);
	const lastOnly = failures(last.receiptHashes);
	assert.ok(lastOnly.some(failure => failure.code === 'OBLIGATION_NOT_DISCHARGED'));
});

for (const slices of [1, 2, 5]) {
	test(`@ac AC-03 @case AC-03.${slices === 1 ? 1 : slices === 2 ? 2 : 3} ${slices} slice(s) run QA end to end and discharge coverage`, async t => {
		const run = createScriptedRun(t, { slices });
		await runAll(run);
		assert.deepEqual(coverage(run).failures(coverage(run).union), []);
		assert.equal(run.closures.length, slices);
		assert.equal(new Set(run.raw.map(request => request.operationId)).size, slices);
		run.raw.forEach((request, index) => assert.equal(request.operationId, expectedId(run, run.shape.sliceIds[index], index)));
	});
}

/** @ac AC-03 an enabling slice is accounted but owns no QA, receipt or coverage */
test('@ac AC-03 @case AC-03.4 an enabling slice adds a task, but no QA dispatch, receipt or coverage change', async t => {
	const run = createScriptedRun(t, { slices: 2, enablingSlice: true });
	assert.equal(run.shape.tasks.length, 3);
	await runAll(run);
	assert.equal(run.raw.length, 2);
	assert.equal(run.intents().length, 2);
	assert.equal(run.shape.receipts.some(receipt => receipt.sliceId === 'enable'), false);
	assert.deepEqual(coverage(run).failures(coverage(run).union), []);
});

/** @ac AC-04 task-segment leases follow the plan's tasks; QA dispatch intents follow its vertical slices */
test('@ac AC-04 @case AC-04.1 @case AC-04.2 tasks and QA dispatch intents are counted separately', async t => {
	for (const enablingSlice of [false, true]) {
		const run = createScriptedRun(t, { slices: 3, enablingSlice });
		await runAll(run);
		assert.equal(run.shape.tasks.length, 3 + (enablingSlice ? 1 : 0));
		assert.equal(run.intents().length, run.shape.slices.filter(slice => slice.kind === 'vertical').length);
		assert.equal(run.budget().counters.logicalDispatches, 3);
	}
});
