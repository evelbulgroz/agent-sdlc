import assert from 'node:assert/strict';
import test from 'node:test';
import { executeApprovedPreflightRepairEdit } from './preflight-repair-executor.ts';

test('@ac AC-02 @case AC-02.4 execution rejects a pending or already-started decision before any edit', async () => {
	for (const state of [
		{ blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', lastError: null },
		{ blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED', lastError: { metadata: {
			preflightRepairConsumed: true, preflightRepairAction: 'approve-preflight-repair', preflightRepairStarted: true,
		} } },
	]) {
		const snapshot = { runId: '2026-12-01-repair', runtimeRevision: 1, state: 'ESCALATED',
			taskPlanFrozen: true, ...state };
		let operations = 0;
		const runtime = {
			runtimeStore: { listEvents: () => [], transaction: (callback) => callback(), getRun: () => snapshot },
			gitCli: () => { operations += 1; },
			onBoundary: () => { operations += 1; },
		};
		await assert.rejects(executeApprovedPreflightRepairEdit({ runtime, snapshot }), /stale, consumed/);
		assert.equal(operations, 0);
	}
});

test('preflight repair rejects an invalid pilot marker before consuming the approval', async () => {
	const runtimeStore = { listEvents: () => [{ eventType: 'PILOT_PLANNING_BOUND', payload: null }],
		transaction: () => assert.fail('must not claim an ordinary repair') };
	await assert.rejects(executeApprovedPreflightRepairEdit({ runtime: { runtimeStore }, snapshot: { runId: 'pilot' } }),
		{ code: 'AUTHORIZATION_INVALID' });
});
