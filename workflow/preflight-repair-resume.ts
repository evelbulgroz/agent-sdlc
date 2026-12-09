import { executeApprovedPreflightRepairEdit } from '../execution/preflight-repair-executor.ts';
import type { RuntimeState } from '../policy/contracts.ts';
import { applyVerifiedPreflightRepair } from './preflight-repair-apply.ts';
import { consumePreflightRepairDecision } from './preflight-repair-decision.ts';
import { verifyPreflightRepair } from './preflight-repair-verifier.ts';
import { stagePreflightQualityRepair } from './preflight-quality-repair-stage.ts';
import { activatePreflightQualityRepair } from './preflight-quality-repair-activate.ts';
import { getRunCheckpointQualityPolicy, type WorkflowRuntimeLike } from './node-helpers.ts';
import { runApprovedQualityCorrection } from './quality-correction-runner.ts';
import type { QualityAnswer } from '../policy/contracts/quality-schema.ts';

export async function resumePreflightRepair({
	runtime, snapshot, response,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
	response: unknown;
}): Promise<Readonly<RuntimeState>> {
	const decision = consumePreflightRepairDecision({ runtime, snapshot, response });
	if (decision.lastError?.metadata?.preflightRepairAction !== 'approve-preflight-repair') return decision;
	if (getRunCheckpointQualityPolicy(runtime, decision)) {
		const staged = stagePreflightQualityRepair({ runtime, snapshot: decision });
		const activated = activatePreflightQualityRepair({ runtime, snapshot: staged });
		const card = activated.lastError?.metadata?.preflightRepairCard;
		const edit = await executeApprovedPreflightRepairEdit({ runtime, snapshot: activated });
		if (edit.execution.status !== 'completed') return edit.snapshot;
		const verification = await verifyPreflightRepair({ runtime, snapshot: edit.snapshot });
		if (!verification.passed) return verification.snapshot;
		const correctionId = activated.lastError?.metadata?.preflightQualityCorrectionId;
		if (!card || !correctionId || typeof card !== 'object') return verification.snapshot;
		const typedCard = card as { bindingHash: string; binding: { taskId: string } };
		const binding = typedCard.bindingHash;
		const ownerTaskId = typedCard.binding.taskId;
		const correctionPayload = {
			owners: [{ taskId: ownerTaskId,
				expectedRevision: 0, editPaths: edit.delta.changedFiles }],
			rerunObligationIds: ['preflight-repair'],
			maxSourceEditIterations: 1,
			expectedBudgetLedgerHash: runtime.runtimeStore.quality.budgetHash(activated.runId),
		};
		const answer: QualityAnswer = {
			schemaVersion: '1.0.0' as const,
			answerId: `preflight-${binding.slice(0, 40)}`,
			interruptId: `preflight-${binding.slice(0, 40)}`,
			bindingHash: binding,
			findingIds: ['preflight-repair'],
			action: 'approve-correction' as const,
			rationale: 'Apply the operator-approved preflight repair and rebuild affected quality checkpoints',
			evidenceHashes: [],
			correction: correctionPayload,
		};
		if (!correctionPayload.owners[0]?.taskId) return verification.snapshot;
		if (typeof correctionId !== 'string') return verification.snapshot;
		return runApprovedQualityCorrection({
			runtime, snapshot: verification.snapshot, answer, correctionId,
		});
	}
	const edit = await executeApprovedPreflightRepairEdit({ runtime, snapshot: decision });
	if (edit.execution.status !== 'completed') return edit.snapshot;
	const verification = await verifyPreflightRepair({ runtime, snapshot: edit.snapshot });
	if (!verification.passed) return verification.snapshot;
	return applyVerifiedPreflightRepair({ runtime, snapshot: verification.snapshot });
}
