import type { ClosureRecord, TaskRevision } from '../policy/contracts/quality-schema.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import type { QualityStorage } from './quality-storage.ts';

export function invalidateCorrectionEvidence(
	storage: QualityStorage,
	dependencies: {
		getTaskRevision(runId: string, taskId: string, revision: number): TaskRevision | null;
		revisionId(taskId: string, revision: number): string;
		closureId(checkpointId: string, revision: number): string;
	},
	input: {
		runId: string;
		correctionId: string;
		affectedTaskIds: readonly string[];
		expectedRevisions: readonly { taskId: string; executionRevision: number }[];
	},
): void {
	const { ctx } = storage;
	ctx.transaction(() => {
		for (const taskId of input.affectedTaskIds) {
			ctx.database.prepare('UPDATE quality_current_revisions SET eligible=0 WHERE run_id=? AND task_id=?')
				.run(input.runId, taskId);
		}
		const invalidate = (kind: string, id: string) => ctx.database.prepare(
			'INSERT OR IGNORE INTO quality_invalidations VALUES (?,?,?,?)',
		).run(input.runId, kind, id, input.correctionId);
		for (const revision of input.expectedRevisions) {
			if (!input.affectedTaskIds.includes(revision.taskId)) continue;
			invalidate('revision', dependencies.revisionId(revision.taskId, revision.executionRevision));
			const prior = dependencies.getTaskRevision(input.runId, revision.taskId, revision.executionRevision);
			for (const hash of prior?.receiptHashes ?? []) invalidate('verification-receipt', hash);
			for (const completion of storage.list<{ receipt: { operationId: string } }>(input.runId, 'completion')) {
				if (prior?.receiptHashes.includes(sha256(completion.receipt))) {
					invalidate('receipt', completion.receipt.operationId);
				}
			}
		}
		for (const closure of storage.list<ClosureRecord>(input.runId, 'closure')) {
			if (!closure.selectedRevisions.some(r => input.affectedTaskIds.includes(r.taskId))) continue;
			invalidate('closure', dependencies.closureId(closure.binding.checkpointId, closure.binding.candidateRevision));
			for (const completion of storage.list<{ receipt: { operationId: string }; invocation: { bindingHash: string } }>(
				input.runId, 'completion')) {
				if (completion.invocation.bindingHash === sha256(closure.binding)) {
					invalidate('receipt', completion.receipt.operationId);
				}
			}
		}
	});
}
