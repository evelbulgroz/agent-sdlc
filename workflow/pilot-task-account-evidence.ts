import type { ArtifactStore } from '../persistence/artifacts.ts';
import type { PilotTaskPairReceipt } from './pilot-task-receipt.ts';
import type { z } from 'zod';

type Receipt = z.infer<typeof PilotTaskPairReceipt>;
type Arm = Receipt['armOrder'][number];
type Operation = { runId: string; operationId: string };
export type PilotAccountReader = (operation: Operation) => {
	modelId: string;
	observationBindingHash: string;
	accountMode: 'process-api-key';
	credentialSource: 'api-authorization-header' | 'codex-isolated-process-key';
	revision: null;
} | undefined;

/** Match ownership evidence to the already recorded, redacted settlement. Never copy credential material. */
export function recordPilotTaskAccountEvidence({
	receipt, receiptHash, runIds, artifactStore, read,
}: {
	receipt: Receipt;
	receiptHash: string;
	runIds: Record<Arm, string>;
	artifactStore: Pick<ArtifactStore, 'writeJson'>;
	read: PilotAccountReader;
}): Partial<Record<Arm, string[]>> {
	const refs: Partial<Record<Arm, string[]>> = {};
	if (receipt.status !== 'completed' || !receipt.ledger) return refs;
	for (const arm of receipt.armOrder) {
		const runId = runIds[arm];
		if (receipt.arms[arm]?.review?.status !== 'PASS') continue;
		const operations = receipt.ledger.operations.filter(op => op.runId === runId && op.phase === 'implementation');
		if (!operations.length) continue;
		try {
			const records = operations.map(op => {
				const source = arm === 'api' ? 'api-authorization-header' : 'codex-isolated-process-key';
				const observed = read({ runId, operationId: op.operationId });
				if (!op.modelObservation || op.usageCompleteness !== 'complete' || !op.settlementHash ||
					observed?.modelId !== op.modelObservation.model || observed.observationBindingHash !== op.modelObservation.bindingHash ||
					observed.accountMode !== 'process-api-key' || observed.credentialSource !== source || observed.revision !== null) return;
				return {
					kind: 'pilot-model-account-attestation', schemaVersion: '1.0.0', receiptHash,
					approvalHash: receipt.approvalHash, manifestHash: receipt.manifestHash, scopeId: receipt.scopeId,
					arm, runId, operationId: op.operationId, modelId: observed.modelId, revision: null,
					observationBindingHash: observed.observationBindingHash, accountMode: observed.accountMode, credentialSource: source,
				};
			});
			if (records.some(row => row === undefined)) continue;
			refs[arm] = records.map(row => artifactStore.writeJson('pilot-model-account-attestation', row, { redactionStatus: 'redacted' }));
		} catch {
			// A missing ownership record is not a reason to discard a settled receipt.
		}
	}
	return refs;
}
