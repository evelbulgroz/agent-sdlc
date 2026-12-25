import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadRunLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { taskSegmentLeaseDigest } from '@evelbulgroz/model-usage-govenor';
import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { RecordedRun } from './run-retention.ts';
import { resolveGovernorLedger } from './run-governor-paths.ts';
import { readRunDiscard } from './run-discard-record.ts';
import { readTaskSegmentLease } from './task-segment-lease.ts';

const STOPPED = new Set([
	'DONE', 'READY_FOR_GIT_APPROVAL', 'BLOCKED', 'ESCALATED', 'FAILED', 'BUDGET_EXHAUSTED',
	'CANCELLED', 'ABORTED', 'SPEC_REJECTED',
]);

export function runQuiescenceReason(
	rootDir: string,
	run: RecordedRun,
): 'runtime-not-stopped' | 'active-governor-reservation' | 'unclosed-segment' | 'unverified-recovery-state' | null {
	if (!STOPPED.has(run.state) || run.stateDoc.activeModelOperationId) return 'runtime-not-stopped';
	try {
		if (!fs.lstatSync(run.databasePath).isFile() || fs.realpathSync(run.databasePath) !== path.resolve(run.databasePath)) {
			return 'unverified-recovery-state';
		}
		const db = new DatabaseSync(run.databasePath, { readOnly: true });
		try {
			const row = db.prepare('SELECT state_json FROM runs WHERE run_id = ?').get(run.runId);
			const state = typeof row?.state_json === 'string' ? JSON.parse(row.state_json) : null;
			if (!state || typeof state !== 'object' || Array.isArray(state) || (state.runId && state.runId !== run.runId)) {
				return 'unverified-recovery-state';
			}
			if (db.prepare(`SELECT 1 FROM events WHERE run_id = ? AND event_type = 'PILOT_PLANNING_BOUND' LIMIT 1`).get(run.runId)) {
				return 'unverified-recovery-state';
			}
		} finally {
			db.close();
		}
	} catch {
		return 'unverified-recovery-state';
	}
	try {
		const local = readTaskSegmentLease(rootDir, run.runId);
		if (local && local.status !== 'drained') return 'unclosed-segment';
		const file = resolveGovernorLedger(rootDir, run.runId);
		if (file) {
			const ledger = loadRunLedger(file, run.runId);
			if (ledger.reservations.length > 0 ||
				Object.values(ledger.operations).some(op => op.state === 'active' || op.state === 'reserved')) {
				return 'active-governor-reservation';
			}
			if (Object.values(ledger.implementation?.segments ?? {}).some(segment => !segment.closure)) return 'unclosed-segment';
			if (local) {
				const segment = ledger.implementation?.segments[local.lease.operationId];
				if (!segment?.closure || taskSegmentLeaseDigest(segment.lease) !== taskSegmentLeaseDigest(local.lease) ||
					sha256(segment.closure.bridge) !== sha256(local.acknowledgement)) return 'unclosed-segment';
			}
		}
		if (local && !file) return 'unclosed-segment';
	} catch {
		return 'unverified-recovery-state';
	}
	return null;
}

export function assertRunQuiescent(rootDir: string, run: RecordedRun): void {
	const reason = runQuiescenceReason(rootDir, run);
	if (reason) throw new SdlcError('STORE_BUSY', `Run ${run.runId} is not safe to remove`, { runId: run.runId, reason });
}

export function pruneDeferReason(rootDir: string, run: RecordedRun): string | null {
	try {
		const discard = readRunDiscard(rootDir, run.runId);
		if (discard && (!discard.completedAt || run.hasWorktree)) return 'discard-cleanup-pending';
	} catch {
		return 'unverified-discard-receipt';
	}
	return runQuiescenceReason(rootDir, run);
}
