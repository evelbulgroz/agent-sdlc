import { makePreflightRepairCard, type PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { loadHostProfileOrFallback } from '../host/host-profile.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { getAndValidateAuthorization, resolvePreflightWorktree, type WorkflowRuntimeLike } from './node-helpers.ts';
import { preflightQualityRepairBasis } from './preflight-quality-repair-basis.ts';

function invalid(): never {
	throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair staging requires a current approved binding');
}

/**
 * Persist the selected quality basis after approval, without selecting revisions or authorizing another edit.
 * The caller must still stage and verify revisions and closures before delivery.
 */
export function stagePreflightQualityRepair({
	runtime, snapshot,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
}): Readonly<RuntimeState> {
	return runtime.runtimeStore.transaction(() => {
		const current = runtime.runtimeStore.getRun(snapshot.runId);
		const metadata = current.lastError?.metadata;
		const raw = metadata?.preflightRepairCard;
		if (current.runtimeRevision !== snapshot.runtimeRevision || current.state !== 'ESCALATED' ||
			current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' || current.pendingInterruptId ||
			metadata?.preflightRepairConsumed !== true || metadata.preflightRepairAction !== 'approve-preflight-repair' ||
			metadata.preflightRepairStarted === true || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
			return invalid();
		}
		const card = raw as PreflightRepairCard;
		const stagedHash = metadata.preflightQualityRepairBasisArtifact;
		if (stagedHash !== undefined && typeof stagedHash !== 'string') return invalid();
		if (!card.binding || card.bindingHash !== sha256(card.binding) || card.binding.runId !== current.runId ||
			card.binding.candidateTreeSha !== current.targetTreeSha ||
			card.binding.failureArtifactHash !== metadata.failurePacketArtifact ||
			(typeof stagedHash === 'string' ? card.binding.runtimeRevision + 2 : card.binding.runtimeRevision + 1) !== current.runtimeRevision) {
			return invalid();
		}
		const decisions = runtime.runtimeStore.listEvents(current.runId).filter(event =>
			event.runtimeRevision === card.binding.runtimeRevision + 1 && event.payload?.preflightRepairConsumed === true &&
			event.payload.action === 'approve-preflight-repair' && event.payload.bindingHash === card.bindingHash &&
			event.payload.taskId === card.binding.taskId);
		if (decisions.length !== 1) return invalid();
		const auth = getAndValidateAuthorization(runtime, current);
		const plan = runtime.runtimeStore.getTaskPlan(current.runId);
		const task = plan?.tasks.find(entry => entry.taskId === card.binding.taskId);
		if (!plan || !task) return invalid();
		const budget = preflightRepairBudget(runtime.runtimeStore, current, auth.maxSemanticRepairs, task, 'approved');
		if (!budget.valid) return invalid();
		const profile = loadHostProfileOrFallback(runtime.rootDir);
		const expected = makePreflightRepairCard({
			runId: current.runId, runtimeRevision: card.binding.runtimeRevision,
			candidateTreeSha: current.targetTreeSha ?? '', failedArgv: card.binding.failedArgv,
			diagnostic: card.binding.diagnostic, failureArtifactHash: card.binding.failureArtifactHash,
			tasks: plan.tasks, allowedPackages: auth.allowedPackages, allowedPathPrefixes: auth.allowedPathPrefixes,
			protectedPaths: [...(profile.policy?.protectedBaselinePaths ?? []), ...(profile.policy?.secretPaths ?? [])],
			highRiskPaths: profile.policy?.highRiskPaths ?? [], allowedOperations: auth.allowedOperations,
			runRemaining: budget.runRemaining,
			taskRemaining: budget.taskRemaining,
		});
		if (!expected || expected.bindingHash !== card.bindingHash) return invalid();
		runtime.artifactStore.readJson(card.binding.failureArtifactHash);
		captureCandidateInventory({ worktreeDir: resolvePreflightWorktree(current),
			baseCommitSha: auth.baseCommitSha, targetTreeSha: card.binding.candidateTreeSha });
		const basis = preflightQualityRepairBasis({ runtime, snapshot: current, ownerTaskId: card.binding.taskId });
		const record = { schemaVersion: '1.0.0', bindingHash: card.bindingHash,
			failureArtifactHash: card.binding.failureArtifactHash, basis };
		if (typeof stagedHash === 'string') {
			const staged = runtime.runtimeStore.listEvents(current.runId).filter(event =>
				event.runtimeRevision === current.runtimeRevision && event.payload?.basisArtifact === stagedHash &&
				event.payload.bindingHash === card.bindingHash && event.payload.taskId === card.binding.taskId);
			if (staged.length !== 1 || sha256(runtime.artifactStore.readJson(stagedHash)) !== sha256(record)) return invalid();
			return current;
		}
		const artifact = runtime.artifactStore.writeJson('preflight-quality-repair-basis', record);
		return runtime.transition(current, {
			to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-quality-stage-${card.bindingHash}`,
			updates: { lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
				message: 'Approved checkpoint repair basis staged; quality verification and selection remain required',
				metadata: { ...metadata, preflightQualityRepairBasisArtifact: artifact } } },
			payload: { bindingHash: card.bindingHash, taskId: card.binding.taskId, basisArtifact: artifact },
		});
	});
}
import { preflightRepairBudget } from './semantic-repair-accounting.ts';
