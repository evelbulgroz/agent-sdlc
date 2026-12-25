import { makePreflightRepairCard, type PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { assertPreflightRepairBaseline } from '../execution/preflight-repair-reconcile.ts';
import { loadHostProfileOrFallback } from '../host/host-profile.ts';
import { assertTaskPlanHash, sha256, type RunAuthorizationRecord, type RuntimeState } from '../policy/contracts.ts';
import { classifyIntegrationDiagnostics, type BoundTestFailure } from '../review/integration-diagnostics.ts';
import type { PreflightFailResult } from '../review/verifier.ts';
import { getRunCheckpointQualityPolicy, resolvePreflightWorktree, type WorkflowRuntimeLike } from './node-helpers.ts';
import { preflightRepairDecisionConsumed } from './preflight-repair-decision.ts';

export function buildVerifiedPreflightRepairOffer({
	runtime, snapshot, auth, result,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
	auth: Readonly<RunAuthorizationRecord>;
	result: Readonly<PreflightFailResult>;
}): PreflightRepairCard | null {
	try {
		const diagnostic: Readonly<BoundTestFailure> | undefined = result.boundTestFailure;
		if (!diagnostic || !result.outputArtifact || !Number.isSafeInteger(result.exitCode) || result.exitCode <= 0 ||
			result.repairable === false || result.candidateVerification ||
			result.failurePacket.classification === 'infrastructure_failure' ||
			classifyIntegrationDiagnostics(result.integrationDiagnostics).category !== 'test_failure' ||
			sha256(result.integrationDiagnostics?.testFailure) !== sha256(diagnostic) ||
			snapshot.taskPlanFrozen !== true || snapshot.pendingInterruptId ||
			preflightRepairDecisionConsumed(runtime, snapshot)) return null;
		const plan = runtime.runtimeStore.getTaskPlan(snapshot.runId);
		if (!plan) return null;
		assertTaskPlanHash(plan, snapshot.taskPlanHash);
		if (sha256(runtime.artifactStore.readJson(result.outputArtifact)) !== sha256(result.failurePacket)) return null;
		captureCandidateInventory({ worktreeDir: resolvePreflightWorktree(snapshot),
			baseCommitSha: auth.baseCommitSha, targetTreeSha: snapshot.targetTreeSha ?? '' });
		const baseTreeSha = String(runtime.gitCli('git', ['rev-parse', `${auth.baseCommitSha}^{tree}`],
			{ cwd: runtime.rootDir, encoding: 'utf8' })).trim();
		assertPreflightRepairBaseline({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, baseTreeSha,
			tasks: plan.tasks, integrationOrder: plan.integrationOrder, failedTreeSha: snapshot.targetTreeSha ?? '' });
		const profile = loadHostProfileOrFallback(runtime.rootDir);
		const common = {
			runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision + 1,
			candidateTreeSha: snapshot.targetTreeSha ?? '', failedArgv: diagnostic.failedArgv,
			diagnostic, failureArtifactHash: result.outputArtifact, tasks: plan.tasks,
			allowedPackages: auth.allowedPackages, allowedPathPrefixes: auth.allowedPathPrefixes,
			protectedPaths: [...(profile.policy?.protectedBaselinePaths ?? []), ...(profile.policy?.secretPaths ?? [])],
			highRiskPaths: profile.policy?.highRiskPaths ?? [], allowedOperations: auth.allowedOperations,
			runRemaining: preflightRepairBudget(runtime.runtimeStore, snapshot, auth.maxSemanticRepairs).runRemaining,
		};
		const provisional = makePreflightRepairCard({ ...common, taskRemaining: 1 });
		const task = plan.tasks.find((entry) => entry.taskId === provisional?.binding.taskId);
		if (!task) return null;
		return makePreflightRepairCard({
			...common, taskRemaining: preflightRepairBudget(runtime.runtimeStore, snapshot, auth.maxSemanticRepairs, task).taskRemaining,
		});
	} catch {
		return null;
	}
}

export async function offerPreflightRepair(
	runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>,
	auth: Readonly<RunAuthorizationRecord>, result: Readonly<PreflightFailResult>,
): Promise<Readonly<RuntimeState> | null> {
	const card = buildVerifiedPreflightRepairOffer({ runtime, snapshot, auth, result });
	if (!card) return null;
	const next = runtime.transition(snapshot, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-repair-offer-${snapshot.runtimeRevision}`,
		updates: { blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
				message: 'A bounded preflight repair requires operator approval',
				metadata: { failurePacketArtifact: result.outputArtifact, preflightRepairCard: card } } },
		payload: { reason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING', failurePacket: result.failurePacket,
			failurePacketArtifact: result.outputArtifact, bindingHash: card.bindingHash },
	});
	await runtime.onBoundary('preflight-repair-offer-recorded', {
		runId: next.runId, runtimeRevision: next.runtimeRevision,
	});
	return next;
}
import { preflightRepairBudget } from './semantic-repair-accounting.ts';
