import { claimImplementationAttempt, readImplementationAttempt, repairTotals } from '../persistence/implementation-attempts.ts';
import type { PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import type { DagTask, RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';

type Store = WorkflowRuntimeLike['runtimeStore'];
type SemanticAttempt = { taskId: string; attemptId: string; inputTree: string; approvalDigest: string };

export function semanticAttemptAdmission(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, attempt: SemanticAttempt) {
	if (!snapshot.repairAccountingVersion) return;
	const result = claimImplementationAttempt(runtime.runtimeStore, {
		...attempt, phase: 'semantic', runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision,
	}, runtime.now());
	if (result.disposition !== 'claimed') {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'An existing semantic edit attempt cannot be dispatched again');
	}
}

export function preflightSemanticAttempt(card: PreflightRepairCard): SemanticAttempt {
	return {
		taskId: card.binding.taskId, attemptId: `preflight:${card.bindingHash}`,
		inputTree: card.binding.candidateTreeSha, approvalDigest: card.bindingHash,
	};
}

export function preflightRepairBudget(
	store: Store, state: Readonly<RuntimeState>, max: number,
	task?: Readonly<DagTask>, stage?: 'approved' | 'executed', card?: PreflightRepairCard,
) {
	if (!state.repairAccountingVersion) {
		const consumed = stage === undefined ? 0 : 1;
		const runCount = state.semanticRepairsCount ?? 0;
		return {
			valid: !consumed || Boolean(task && task.repairCount >= 1 && runCount >= 1),
			runRemaining: max - runCount + consumed,
			taskRemaining: task ? (task.maxAutonomousRepairs ?? 2) - task.repairCount + consumed : 1,
		};
	}
	let matched = false;
	if (card && stage === 'executed') {
		const binding = preflightSemanticAttempt(card);
		const claim = readImplementationAttempt(store, state.runId, binding.attemptId);
		matched = claim?.debited === true && claim.input.phase === 'semantic' &&
			claim.input.taskId === binding.taskId && claim.input.inputTree === binding.inputTree &&
			claim.input.approvalDigest === binding.approvalDigest;
	}
	return {
		valid: stage !== 'executed' || matched,
		runRemaining: max - repairTotals(store, state.runId).debits + Number(matched),
		taskRemaining: 1,
	};
}

export function projectedSemanticRepairs(store: Store, snapshot: Readonly<RuntimeState>): number {
	return snapshot.repairAccountingVersion ? repairTotals(store, snapshot.runId).debits : snapshot.semanticRepairsCount ?? 0;
}
