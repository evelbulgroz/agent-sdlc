import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadRunLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { withSegmentFixture } from '../testing/governor-segment-fixture.mjs';
import { archiveCompletedLedgerRuns } from './ledger-archive.ts';
import { summarizeLedgerTotals } from './run-archive.ts';

const runId = 'segment-ledger';
const admittedAtMs = Date.parse('2026-01-01T00:00:00Z');
const deadlineAtMs = admittedAtMs + 60_000;

function segmentLedger(segments) {
	return withSegmentFixture({
		runId, policyVersion: '1.1.0', pricingVersion: '1.0.0',
		createdAt: new Date(admittedAtMs).toISOString(), runDeadlineAt: new Date(deadlineAtMs).toISOString(),
		operations: {}, attempts: [], reservations: [],
	}, segments);
}

test('projects settled, partial, unresolved and unspent CLI usage identically from live and archived validated ledgers', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-segments-'));
	t.after(() => fs.rmSync(root, { force: true, recursive: true }));
	const runs = path.join(root, 'tools/.model-usage/runs');
	fs.mkdirSync(runs, { recursive: true });
	const live = path.join(runs, `${runId}.json`);
	fs.writeFileSync(live, JSON.stringify(segmentLedger({
		settled: { usage: { kind: 'complete', estimateMicrousd: 45, inputTokens: 25, outputTokens: 2 }, closed: true, dispatched: true },
		partial: { usage: { kind: 'partial', estimateMicrousd: 130, inputTokens: 80, outputTokens: 4 }, closed: true, dispatched: true },
		unknown: { usage: { kind: 'missing' }, dispatched: true, hold: true },
		working: { usage: { kind: 'missing' } },
		unspent: { usage: { kind: 'proven-no-execution' }, closed: true },
	})));
	const snapshot = path.join(root, 'ledger.json');
	fs.copyFileSync(live, snapshot);
	const totals = summarizeLedgerTotals(loadRunLedger(live, runId));
	assert.deepEqual(totals, {
		byRole: {},
		segments: {
			admitted: 5, dispatched: 3, open: 2, provenNotExecuted: 1,
			usage: { complete: 1, partial: 1, missing: 2 },
			inputTokens: 105, outputTokens: 6, physicalCalls: null, confirmedBillingMicrousd: null,
			settledEstimateMicrousd: 45, activeExposureMicrousd: 100, financialHoldMicrousd: 230,
		},
	});
	assert.deepEqual(summarizeLedgerTotals(loadRunLedger(snapshot, runId)), totals);
	assert.deepEqual(archiveCompletedLedgerRuns(root).archived, []);
	assert.equal(fs.existsSync(live), true);
	assert.throws(() => loadRunLedger(snapshot, 'other-run'), /runId/);
});

test('does not turn absent CLI measurements into zero tokens or add segments to a legacy envelope', () => {
	assert.equal(summarizeLedgerTotals(null), null);
	assert.deepEqual(summarizeLedgerTotals({ attempts: [] }), { byRole: {} });
	const empty = summarizeLedgerTotals(loadRunLedger(segmentLedger({}), runId));
	assert.equal(empty.segments.inputTokens, null);
	assert.equal(empty.segments.outputTokens, null);
	assert.equal(empty.segments.admitted, 0);
});
