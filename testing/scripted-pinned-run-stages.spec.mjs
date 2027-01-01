import assert from 'node:assert/strict';
import test from 'node:test';
import { qaCheckpointAttemptKey } from '../review/critic-budget.ts';
import { buildCriticOperationId, computeScopeDigest } from '../review/critic-review.ts';
import { checkFinalObligationEvidence } from '../workflow/final-obligation-evidence.ts';
import { candidateReceiptHashes } from '../workflow/pinned-preflight-source.ts';
import { createScriptedRun } from './scripted-pinned-run-fixture.mjs';

const finalId = (run, generation) => buildCriticOperationId({
	runId: run.runId, phase: 'qa', generation,
	scopeDigest: computeScopeDigest(qaCheckpointAttemptKey({
		approvedSpecHash: 'a'.repeat(64), taskPlanHash: 'b'.repeat(64),
		treeSha: String(run.shape.sliceIds.length + 1).padStart(40, 'd'), sliceId: null, checkpointKind: 'final' })),
});

/** Every stage that only works for one slice is named here and must hold for 1, 2 and 5 slices. */
for (const slices of [1, 2, 5]) {
	test(`@ac AC-08 @case AC-08.1 ${slices}-slice run passes every stage up to the final review`, async t => {
		const run = createScriptedRun(t, { slices, enablingSlice: slices > 1 });
		const stages = [];
		stages.push(['implementer segment', run.shape.tasks.length === slices + (slices > 1 ? 1 : 0)]);
		for (const sliceId of run.shape.sliceIds) {
			const before = run.raw.length;
			assert.equal((await run.runSlice(sliceId)).status, 'PASS', `slice QA ${sliceId}`);
			const intent = run.intents().find(entry => entry.governorOperationId === run.raw[before].operationId);
			stages.push(['slice QA id', Boolean(intent)]);
		}
		stages.push(['slice closure receipts', run.closures.length === slices]);
		const runtime = { runtimeStore: { quality: { listClosures: () => run.closures } } };
		const union = candidateReceiptHashes(runtime, run.runId, { closure: run.closures.at(-1) });
		const failures = checkFinalObligationEvidence({
			acceptanceCriteria: run.shape.acceptanceCriteria, obligations: run.shape.obligations,
			receipts: union.map(hash => run.store.quality.getReceiptByHash(run.runId, hash)),
		});
		stages.push(['preflight coverage union', failures.length === 0]);
		const before = run.raw.length;
		const final = await run.runFinal();
		assert.equal(final.status, 'PASS', JSON.stringify(final));
		assert.equal(run.raw.length, before + 1);
		const requested = run.raw[before].operationId;
		stages.push(['final review dispatch id', requested === finalId(run, slices)]);
		assert.ok(run.intents().some(entry => entry.governorOperationId === requested), 'final review id was reserved');
		assert.deepEqual(stages.filter(([, ok]) => !ok).map(([name]) => name), []);
	});
}
