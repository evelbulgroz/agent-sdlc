import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ModelUsageLedger, loadRunLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { archiveCompletedLedgerRuns } from './ledger-archive.ts';
import { buildAttempt } from '../testing/governor-segment-fixture.mjs';

function createTempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-ledger-archive-test-'));
}

function envelope(runId, state, amounts = []) {
	const op = {
		inputHash: 'a'.repeat(64), state, consumer: 'agent-sdlc', profile: 'implementer',
		attribution: {}, ownerToken: 'owner', ownerPid: process.pid,
		firstReservedAt: '2026-01-01T00:00:00Z', operationDeadlineAt: '2026-01-01T01:00:00Z',
		usageRecordIds: [],
		route: { routeId: 'openai-gpt-5', provider: 'openai', model: 'gpt-5', canonicalVendor: 'openai' },
		...(state === 'succeeded' ? { output: null } : {}),
	};
	const attempts = amounts.map(([prompt, physicalCalls, cost], i) => {
		const attempt = buildAttempt({
			id: `record-${i}`, attId: `attempt-${i}`, resId: `res-${i}`, opId: 'op',
			profile: 'implementer', prompt, completion: 0, cost, usageSource: 'provider',
		});
		attempt.charge.physicalCalls = physicalCalls;
		op.usageRecordIds.push(attempt.usageRecordId);
		return attempt;
	});
	return {
		schemaVersion: '1.2.0', runId, policyVersion: '1.0.0', pricingVersion: '1.0.0',
		createdAt: op.firstReservedAt, runDeadlineAt: op.operationDeadlineAt,
		operations: { op }, reservations: [], attempts,
	};
}

test('archiveCompletedLedgerRuns: returns empty when runs directory does not exist', () => {
	const tempDir = createTempRoot();
	try {
		const result = archiveCompletedLedgerRuns(tempDir);
		assert.deepEqual(result, {
			archived: [],
			freedTokens: 0,
			freedCalls: 0,
			freedCostMicrousd: 0,
		});
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('archiveCompletedLedgerRuns: archives completed runs and preserves active and current runs', () => {
	const tempDir = createTempRoot();
	try {
		const runsDir = path.join(tempDir, 'tools/.model-usage/runs');
		fs.mkdirSync(runsDir, { recursive: true });

		// 1. Current run (should NOT be archived)
		const currentRun = envelope('active-current-run', 'succeeded', [[1000, 1, 100]]);
		fs.writeFileSync(path.join(runsDir, 'active-current-run.json'), JSON.stringify(currentRun));

		// 2. Run with active reservations (should NOT be archived)
		const activeReservationRun = envelope('in-flight-run', 'active');
		activeReservationRun.reservations.push({
			id: 'res-1', attemptId: 'attempt-1', operationId: 'op', ownerToken: 'owner', ownerPid: process.pid,
			...activeReservationRun.operations.op.route, routeClass: 'standard',
			consumer: 'agent-sdlc', profile: 'implementer', reservedAt: activeReservationRun.createdAt,
			deadlineAt: activeReservationRun.runDeadlineAt, retryIndex: 0, failoverIndex: 0,
			charge: { totalTokens: 2000, promptTokens: 2000, completionTokens: 0, physicalCalls: 1, costMicrousd: 200, premiumRequestUnits: 1 },
			runLimitSnapshot: { maxTotalTokens: 10000, maxPhysicalCalls: 5, maxCostMicrousd: 10000, maxPremiumRequestUnits: 5 },
			estimator: { name: 'char-div-4', version: '1.0.0' },
		});
		fs.writeFileSync(path.join(runsDir, 'in-flight-run.json'), JSON.stringify(activeReservationRun));

		// 3. Completed run without reservations (SHOULD be archived)
		const completedRun = envelope('old-completed-run', 'succeeded', [[5000, 2, 500], [3000, 1, 300]]);
		fs.writeFileSync(path.join(runsDir, 'old-completed-run.json'), JSON.stringify(completedRun));
		const held = { ...structuredClone(activeReservationRun), runId: 'held-run' };
		new ModelUsageLedger({ stateRoot: path.dirname(runsDir) }).recoverEnvelope(held, Date.parse('2026-01-02'));
		fs.writeFileSync(path.join(runsDir, 'held-run.json'), JSON.stringify(held));
		for (const fixture of [currentRun, activeReservationRun, completedRun, held]) {
			loadRunLedger(fixture, fixture.runId);
		}

		const result = archiveCompletedLedgerRuns(tempDir, { currentRunId: 'active-current-run' });

		assert.deepEqual(result.archived, ['old-completed-run']);
		assert.equal(result.freedTokens, 8000);
		assert.equal(result.freedCalls, 3);
		assert.equal(result.freedCostMicrousd, 800);

		// Verify files on disk
		assert.equal(fs.existsSync(path.join(runsDir, 'active-current-run.json')), true);
		assert.equal(fs.existsSync(path.join(runsDir, 'in-flight-run.json')), true);
		assert.equal(fs.existsSync(path.join(runsDir, 'held-run.json')), true);
		assert.equal(fs.existsSync(path.join(runsDir, 'old-completed-run.json')), false);

		const archiveDir = path.join(tempDir, 'tools/.model-usage/archive');
		assert.equal(fs.existsSync(path.join(archiveDir, 'old-completed-run.json')), true);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('archiveCompletedLedgerRuns: preserves unreadable or unsupported ledgers in place', () => {
	const tempDir = createTempRoot();
	try {
		const runsDir = path.join(tempDir, 'tools/.model-usage/runs');
		fs.mkdirSync(runsDir, { recursive: true });

		const file = path.join(runsDir, 'corrupt-run.json');
		for (const bytes of ['NOT_VALID_JSON{', JSON.stringify({
			...envelope('corrupt-run', 'succeeded'), schemaVersion: '9.0.0',
		})]) {
			fs.writeFileSync(file, bytes);
			assert.deepEqual(archiveCompletedLedgerRuns(tempDir).archived, []);
			assert.equal(fs.readFileSync(file, 'utf8'), bytes);
		}
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});
