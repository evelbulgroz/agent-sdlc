import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { getAndValidateAuthorization, resolvePreflightWorktree, type WorkflowRuntimeLike } from './node-helpers.ts';
import { stagePreflightQualityRepair } from './preflight-quality-repair-stage.ts';

function invalid(): never {
	throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair activation is stale or incomplete');
}

/**
 * Invalidate affected evidence only alongside a durable approved correction record.
 * Completion remains disabled until repaired revisions and quality closures are verified.
 */
export function activatePreflightQualityRepair({
	runtime, snapshot,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
}): Readonly<RuntimeState> {
	return runtime.runtimeStore.transaction(() => {
		const current = runtime.runtimeStore.getRun(snapshot.runId);
		const metadata = current.lastError?.metadata;
		const basisArtifact = metadata?.preflightQualityRepairBasisArtifact;
		const priorId = metadata?.preflightQualityCorrectionId;
		if (current.runtimeRevision !== snapshot.runtimeRevision || current.state !== 'ESCALATED' ||
			current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' ||
			metadata?.preflightRepairConsumed !== true || metadata.preflightRepairAction !== 'approve-preflight-repair' ||
			metadata.preflightRepairStarted === true || typeof basisArtifact !== 'string' ||
			(priorId !== undefined && typeof priorId !== 'string')) return invalid();
		if (typeof priorId === 'string') {
			const correction = runtime.runtimeStore.quality.getCorrection(current.runId, priorId);
			const record = runtime.artifactStore.readJson(basisArtifact);
			const basis = record.basis;
			const auth = getAndValidateAuthorization(runtime, current);
			if (!correction || !('source' in correction) || correction.source !== 'preflight' ||
				correction.status !== 'invalidated' || correction.basisArtifact !== basisArtifact ||
				!basis || typeof basis !== 'object' || Array.isArray(basis) ||
				!('authorizationHash' in basis) || basis.authorizationHash !== sha256(auth) ||
				!('budgetLedgerHash' in basis) ||
				basis.budgetLedgerHash !== runtime.runtimeStore.quality.budgetHash(current.runId) ||
				!runtime.runtimeStore.listEvents(current.runId).some(event =>
					event.runtimeRevision === current.runtimeRevision && event.payload?.correctionId === priorId &&
					event.payload.basisArtifact === basisArtifact)) return invalid();
			captureCandidateInventory({ worktreeDir: resolvePreflightWorktree(current),
				baseCommitSha: auth.baseCommitSha, targetTreeSha: current.targetTreeSha ?? '' });
			return current;
		}
		const staged = stagePreflightQualityRepair({ runtime, snapshot: current });
		runtime.runtimeStore.quality.beginPreflightQualityCorrection(current.runId, basisArtifact, correction => {
			runtime.transition(staged, {
				to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-quality-activate-${correction.correctionId}`,
				updates: { lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
					message: 'Approved checkpoint repair invalidated affected evidence; staged verification remains required',
					metadata: { ...staged.lastError?.metadata, preflightQualityCorrectionId: correction.correctionId } } },
				payload: { correctionId: correction.correctionId, bindingHash: correction.binding.bindingHash, basisArtifact },
			});
		});
		return runtime.runtimeStore.getRun(current.runId);
	});
}
