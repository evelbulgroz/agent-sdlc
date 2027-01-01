import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyDraft } from '../policy/contracts.ts';
import { approvedInputHash } from '../workflow/specification.ts';
import { evaluatePinnedPreflightCoverage } from '../workflow/pinned-preflight-source.ts';
import { createScriptedRun } from './scripted-pinned-run-fixture.mjs';

const MANIFEST = '9'.repeat(64);

/** Drives the production coverage evaluation with the closures the slice QA stage accepted. */
function evaluate(run, closuresSeenByFinal) {
	const draft = { ...emptyDraft('Scripted run'), acceptanceCriteria: run.shape.acceptanceCriteria };
	const approvedSpecHash = approvedInputHash(draft, MANIFEST);
	const bound = run.closures.map(closure => ({ ...closure, binding: { ...closure.binding, approvedSpecHash } }));
	const last = bound.at(-1);
	const runtime = {
		rootDir: run.runtimeDir, gitCli: () => '',
		artifactStore: { readJson: () => draft },
		runtimeStore: { quality: {
			listClosures: () => closuresSeenByFinal(bound),
			getReceiptByHash: (_runId, hash) => run.store.quality.getReceiptByHash(run.runId, hash),
		} },
	};
	const snapshot = { runId: run.runId, draftArtifact: 'draft', taskManifestHash: MANIFEST };
	const context = { closure: last, worktreeDir: `${run.runtimeDir}/candidate`,
		plan: { evidenceObligations: run.shape.obligations } };
	return evaluatePinnedPreflightCoverage(runtime, snapshot, context, [], []).failures;
}

test('@ac AC-08 @case AC-08.2 preflight coverage proves all three slices from their accepted closures, not the last one alone', async t => {
	const run = createScriptedRun(t, { slices: 3, receiptsPerSlice: 2 });
	for (const sliceId of run.shape.sliceIds) assert.equal((await run.runSlice(sliceId)).status, 'PASS');
	assert.deepEqual(evaluate(run, closures => closures), []);
	const lastOnly = evaluate(run, closures => closures.slice(-1));
	assert.ok(lastOnly.some(failure => failure.code === 'OBLIGATION_NOT_DISCHARGED'), 'a last-closure-only read must deny');
});
