import assert from 'node:assert/strict';
import test from 'node:test';
import { computeContinuation, pinnedQaPending } from '../cli/continuation.ts';
import { SdlcError } from '../policy/errors.ts';
import { newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { routeAfterQaCritic } from './graph-topology.ts';
import { executePinnedCodexQualification } from './pinned-codex-workflow.ts';

test('an older ready event with a mismatched workspace hash is rejected, and a slice hop resumes execution', async t => {
	const { input, store } = setup(t);
	await exercisePinnedCodexGraph(t, input, store, newPath, { probe: { async after({ outcome, store: live, frozen, runtime }) {
		assert.equal(outcome.state, 'EXECUTING_IMPLEMENTATION', outcome.message ?? JSON.stringify(outcome.lastError));
		const listed = () => live.listEvents(frozen.runId);
		const prepared = listed().find(event => event.eventType === 'PINNED_WORKSPACE_PREPARED');
		const ready = listed().find(event => event.eventType === 'PINNED_WORKSPACE_READY');
		assert.ok(ready.runtimeRevision > prepared.runtimeRevision);
		const engine = runtime(live);
		let snapshot = live.getRun(frozen.runId);
		snapshot = engine.transition(snapshot, {
			to: 'REVIEWING_QA', eventType: 'REVIEW_EVALUATED', causalId: 'review-hop', updates: {}, payload: { kind: 'probe' },
		});
		snapshot = engine.transition(snapshot, {
			to: 'EXECUTING_IMPLEMENTATION', eventType: 'REVIEW_EVALUATED', causalId: 'pinned-slice-continue-probe',
			updates: {}, payload: { kind: 'pinned-slice-qa-outcome', status: 'PASS' },
		});
		assert.ok(snapshot.runtimeRevision > ready.runtimeRevision);
		assert.equal(routeAfterQaCritic({ snapshot }), 'execute_tasks');
		assert.equal(pinnedQaPending(live, snapshot), null);
		assert.deepEqual(computeContinuation(snapshot, { pinnedQaPending: null }),
			{ action: 'resume', reason: 'INFRASTRUCTURE_RETRY' });
		await assert.rejects(() => executePinnedCodexQualification(engine, live.getRun(frozen.runId)), error =>
			error instanceof SdlcError && error.metadata.reason !== 'PINNED_WORKSPACE_BINDING_UNAVAILABLE');
		const forged = { ...listed().find(event => event.eventType === 'PINNED_WORKSPACE_READY'), outputHash: 'f'.repeat(64) };
		live.database.prepare('UPDATE events SET event_json = ? WHERE event_id = ?').run(JSON.stringify(forged), forged.eventId);
		await assert.rejects(() => executePinnedCodexQualification(engine, live.getRun(frozen.runId)), error =>
			error instanceof SdlcError && error.metadata.reason === 'PINNED_WORKSPACE_BINDING_UNAVAILABLE');
	} } });
});
