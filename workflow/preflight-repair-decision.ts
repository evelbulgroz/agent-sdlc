import { makePreflightRepairCard, parsePreflightRepairReply, type PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { loadHostProfileOrFallback } from '../host/host-profile.ts';
import { assertTaskPlanHash, sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { getAndValidateAuthorization, getRunCheckpointQualityPolicy, resolvePreflightWorktree,
	type WorkflowRuntimeLike } from './node-helpers.ts';
import { preflightRepairBudget } from './semantic-repair-accounting.ts';

function invalid(): never {
	throw new SdlcError('INVALID_INPUT', 'Preflight repair decision is stale, consumed, or outside authorization');
}

export function preflightRepairDecisionConsumed(
	runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>,
): boolean {
	if (snapshot.lastError?.metadata?.preflightRepairConsumed === true) return true;
	return runtime.runtimeStore.listEvents(snapshot.runId).some((event) =>
		event.payload != null && typeof event.payload === 'object' &&
		'preflightRepairConsumed' in event.payload && event.payload.preflightRepairConsumed === true);
}

/**
 * Persist the approval before execution. A consumed approval is never replayed after interruption.
 */
export function consumePreflightRepairDecision({
	runtime, snapshot, response,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
	response: unknown;
}): Readonly<RuntimeState> {
	return runtime.runtimeStore.transaction(() => {
		const current = runtime.runtimeStore.getRun(snapshot.runId);
		if (current.runtimeRevision !== snapshot.runtimeRevision || current.state !== 'ESCALATED' ||
			current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_PENDING' || current.taskPlanFrozen !== true ||
			preflightRepairDecisionConsumed(runtime, current)) return invalid();
		const metadata = current.lastError?.metadata;
		const raw = metadata?.preflightRepairCard;
		if (!raw || typeof raw !== 'object' || Array.isArray(raw) || metadata?.preflightRepairConsumed === true) return invalid();
		const card = raw as PreflightRepairCard;
		if (!card.binding || typeof card.binding !== 'object' || typeof card.bindingHash !== 'string' ||
			card.bindingHash !== sha256(card.binding) || card.binding.runId !== current.runId ||
			card.binding.runtimeRevision !== current.runtimeRevision ||
			card.binding.candidateTreeSha !== current.targetTreeSha ||
			card.binding.failureArtifactHash !== metadata?.failurePacketArtifact) return invalid();
		const action = parsePreflightRepairReply(card, response);
		if (!action) return invalid();
		const auth = getAndValidateAuthorization(runtime, current);
		const plan = runtime.runtimeStore.getTaskPlan(current.runId);
		if (!plan) return invalid();
		assertTaskPlanHash(plan, current.taskPlanHash);
		const task = plan.tasks.find((item) => item.taskId === card.binding.taskId);
		if (!task) return invalid();
		const budget = preflightRepairBudget(runtime.runtimeStore, current, auth.maxSemanticRepairs, task);
		const profile = loadHostProfileOrFallback(runtime.rootDir);
		const expected = makePreflightRepairCard({
			runId: current.runId, runtimeRevision: current.runtimeRevision,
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
		if (action === 'approve-preflight-repair') {
			captureCandidateInventory({
				worktreeDir: resolvePreflightWorktree(current), baseCommitSha: auth.baseCommitSha,
				targetTreeSha: card.binding.candidateTreeSha,
			});
			if (!current.repairAccountingVersion) {
				runtime.runtimeStore.updateTaskStatus(current.runId, task.taskId, { repairCount: task.repairCount + 1 });
			}
		}
		return runtime.transition(current, {
			to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-repair-decision-${card.bindingHash}`,
			updates: {
				blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
				...(action === 'approve-preflight-repair' && !current.repairAccountingVersion
					? { semanticRepairsCount: (current.semanticRepairsCount ?? 0) + 1 } : {}),
				lastError: {
					code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
					message: action === 'stop' ? 'Operator stopped preflight repair' : 'Preflight repair approval consumed',
					metadata: { ...metadata, preflightRepairConsumed: true, preflightRepairAction: action },
				},
			},
			payload: { preflightRepairConsumed: true, bindingHash: card.bindingHash, action, taskId: task.taskId },
		});
	});
}

export function claimPreflightRepairExecution({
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
			current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' ||
			metadata?.preflightRepairConsumed !== true || metadata.preflightRepairAction !== 'approve-preflight-repair' ||
			metadata.preflightRepairStarted === true || !raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
		const card = raw as PreflightRepairCard;
		if (!card.binding || typeof card.binding !== 'object' || card.bindingHash !== sha256(card.binding) ||
			card.binding.runId !== current.runId ||
			(card.binding.runtimeRevision + 1 !== current.runtimeRevision &&
				card.binding.runtimeRevision + 3 !== current.runtimeRevision &&
				card.binding.runtimeRevision + 2 !== current.runtimeRevision) ||
			card.binding.candidateTreeSha !== current.targetTreeSha ||
			card.binding.failureArtifactHash !== metadata.failurePacketArtifact || current.taskPlanFrozen !== true) return invalid();
		const auth = getAndValidateAuthorization(runtime, current);
		const plan = runtime.runtimeStore.getTaskPlan(current.runId);
		if (!plan) return invalid();
		assertTaskPlanHash(plan, current.taskPlanHash);
		const task = plan.tasks.find((item) => item.taskId === card.binding.taskId);
		if (!task) return invalid();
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
		captureCandidateInventory({
			worktreeDir: resolvePreflightWorktree(current), baseCommitSha: auth.baseCommitSha,
			targetTreeSha: card.binding.candidateTreeSha,
		});
		return runtime.transition(current, {
			to: 'ESCALATED', eventType: 'REPAIR_STARTED', causalId: `preflight-repair-start-${card.bindingHash}`,
			updates: { lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
				message: 'Approved preflight repair started; interruption requires adjudication',
				metadata: { ...metadata, preflightRepairStarted: true } } },
			payload: { bindingHash: card.bindingHash, taskId: task.taskId, preflightRepairStarted: true },
		});
	});
}
