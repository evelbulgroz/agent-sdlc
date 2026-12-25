import fs from 'node:fs';
import path from 'node:path';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';

export interface ArchiveLedgerRunsResult {
	archived: string[];
	freedTokens: number;
	freedCalls: number;
	freedCostMicrousd: number;
}

/**
 * Scans tools/.model-usage/runs/ for completed or inactive run envelopes
 * and archives them to tools/.model-usage/archive/.
 *
 * An envelope is eligible for archiving if:
 * 1. It is not the currently active run (options.currentRunId).
 * 2. It has no reservation, recovery charge, or registered implementation.
 */
export function archiveCompletedLedgerRuns(
	rootDir: string,
	options: { currentRunId?: string } = {},
): ArchiveLedgerRunsResult {
	const currentRunId = options.currentRunId;
	const stateRoot = path.resolve(rootDir, 'tools/.model-usage');
	const runsRoot = path.join(stateRoot, 'runs');
	const archiveRoot = path.join(stateRoot, 'archive');
	const result: ArchiveLedgerRunsResult = {
		archived: [], freedTokens: 0, freedCalls: 0, freedCostMicrousd: 0,
	};
	if (!fs.existsSync(runsRoot)) return result;

	let validated = false;
	try {
		new ModelUsageLedger({ stateRoot }).withState((envelopes) => {
			validated = true;
			for (const envelope of envelopes) {
				const { runId } = envelope;
				if (runId === currentRunId || envelope.reservations.length > 0 || envelope.implementation ||
					Object.values(envelope.operations).some(op => ['reserved', 'active', 'recovery_charged'].includes(op.state)) ||
					envelope.attempts.some(attempt => attempt.outcome === 'recovery_charged')) continue;

				fs.mkdirSync(archiveRoot, { recursive: true, mode: 0o700 });
				const destination = path.join(archiveRoot, `${runId}.json`);
				if (fs.existsSync(destination)) continue;
				fs.renameSync(path.join(runsRoot, `${runId}.json`), destination);
				result.archived.push(runId);
				for (const { charge } of envelope.attempts) {
					result.freedTokens += charge.totalTokens;
					result.freedCalls += charge.physicalCalls;
					if (typeof charge.costMicrousd === 'number') result.freedCostMicrousd += charge.costMicrousd;
				}
			}
		}, { recover: false });
	} catch (error) {
		if (validated) throw error;
		// If locking or validation failed, nothing proved these ledgers movable.
	}
	return result;
}
