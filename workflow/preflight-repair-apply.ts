import fs from 'node:fs';
import path from 'node:path';
import { makePreflightRepairCard, type PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { projectPreflightRepairTaskDelta } from '../execution/preflight-repair-reconcile.ts';
import { requireDeletionProof } from '../execution/reference-proof.ts';
import { loadHostProfileOrFallback } from '../host/host-profile.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { assertTaskPlanHash, sha256, validatePreflightBinding, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { getAndValidateAuthorization, getRunCheckpointQualityPolicy, resolvePreflightWorktree,
	type WorkflowRuntimeLike } from './node-helpers.ts';

function invalid(message: string): never {
	throw new SdlcError('POLICY_VIOLATION', message);
}

/**
 * Selects a proven legacy task revision and starts a fresh review generation.
 * Checkpoint-quality plans need their separate staged revision and closure protocol.
 */
export function applyVerifiedPreflightRepair({
	runtime, snapshot,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
}): Readonly<RuntimeState> {
	const current = runtime.runtimeStore.getRun(snapshot.runId);
	const metadata = current.lastError?.metadata;
	const rawCard = metadata?.preflightRepairCard;
	const editHash = metadata?.preflightRepairEditArtifact;
	const verificationHash = metadata?.preflightRepairVerificationArtifact;
	const worktree = metadata?.preflightRepairWorktreePath;
	if (current.runtimeRevision !== snapshot.runtimeRevision || current.state !== 'ESCALATED' ||
		current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' ||
		current.pendingInterruptId || metadata?.preflightRepairConsumed !== true ||
		metadata.preflightRepairAction !== 'approve-preflight-repair' ||
		metadata.preflightRepairStarted !== true || metadata.preflightRepairVerificationStarted !== true ||
		!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard) ||
		typeof editHash !== 'string' || typeof verificationHash !== 'string' || typeof worktree !== 'string') {
		return invalid('Preflight repair evidence is missing or stale');
	}
	const card = rawCard as PreflightRepairCard;
	const edit = runtime.artifactStore.readJson(editHash);
	const evidence = runtime.artifactStore.readJson(verificationHash);
	if (!card.binding || card.bindingHash !== sha256(card.binding) || card.binding.runId !== current.runId ||
		card.binding.candidateTreeSha !== current.targetTreeSha || card.binding.failureArtifactHash !== metadata.failurePacketArtifact ||
		edit.bindingHash !== card.bindingHash || edit.taskId !== card.binding.taskId || edit.executionStatus !== 'completed' ||
		edit.failedCandidateTreeSha !== card.binding.candidateTreeSha ||
		edit.originalFailureArtifactHash !== card.binding.failureArtifactHash ||
		evidence.bindingHash !== card.bindingHash || evidence.editArtifact !== editHash || evidence.passed !== true ||
		evidence.stage !== 'integration' || evidence.originalFailureArtifactHash !== card.binding.failureArtifactHash ||
		evidence.candidateTreeSha !== edit.candidateTreeSha ||
		JSON.stringify(evidence.failedArgv) !== JSON.stringify(card.binding.failedArgv) ||
		typeof edit.candidateTreeSha !== 'string' || !/^[a-f0-9]{40}$/.test(edit.candidateTreeSha) ||
		typeof edit.patchHash !== 'string' || !Array.isArray(edit.changedPaths) ||
		!edit.changedPaths.every((item) => typeof item === 'string')) {
		return invalid('Preflight repair evidence does not match the approval');
	}
	const binding = validatePreflightBinding(evidence.binding);
	const candidateTreeSha = edit.candidateTreeSha;
	const auth = getAndValidateAuthorization(runtime, current);
	if (binding.baseCommitSha !== auth.baseCommitSha || binding.targetTreeSha !== candidateTreeSha ||
		binding.preflightResultHash !== evidence.preflightResultHash ||
		binding.command !== card.binding.failedArgv.join(' ')) return invalid('Repair verification binding changed');
	const plan = runtime.runtimeStore.getTaskPlan(current.runId);
	if (!plan || current.taskPlanFrozen !== true) return invalid('Repair needs a frozen task plan');
	assertTaskPlanHash(plan, current.taskPlanHash);
	if (getRunCheckpointQualityPolicy(runtime, current)) {
		return invalid('Checkpoint-quality repair requires staged revisions and closure rebuilding');
	}
	const task = plan.tasks.find((item) => item.taskId === card.binding.taskId);
	if (!task) return invalid('Approved repair owner is missing');
	const budget = preflightRepairBudget(runtime.runtimeStore, current, auth.maxSemanticRepairs, task, 'executed', card);
	if (!budget.valid) return invalid('Approved repair debit is missing or stale');
	const profile = loadHostProfileOrFallback(runtime.rootDir);
	const expected = makePreflightRepairCard({
		runId: current.runId, runtimeRevision: card.binding.runtimeRevision, candidateTreeSha: card.binding.candidateTreeSha,
		failedArgv: card.binding.failedArgv, diagnostic: card.binding.diagnostic,
		failureArtifactHash: card.binding.failureArtifactHash, tasks: plan.tasks,
		allowedPackages: auth.allowedPackages, allowedPathPrefixes: auth.allowedPathPrefixes,
		protectedPaths: [...(profile.policy?.protectedBaselinePaths ?? []), ...(profile.policy?.secretPaths ?? [])],
		highRiskPaths: profile.policy?.highRiskPaths ?? [], allowedOperations: auth.allowedOperations,
		runRemaining: budget.runRemaining,
		taskRemaining: budget.taskRemaining,
	});
	if (!expected || expected.bindingHash !== card.bindingHash) return invalid('Repair authorization or owner changed');
	runtime.artifactStore.readJson(card.binding.failureArtifactHash);
	const runRoot = fs.realpathSync(path.join(liveRunRoot(runtime.rootDir), current.runId));
	const worktreeRoot = fs.realpathSync(path.join(runRoot, 'worktrees'));
	const realWorktree = fs.realpathSync(worktree);
	if (path.dirname(realWorktree) !== worktreeRoot || !path.basename(realWorktree).startsWith('preflight-repair-')) {
		return invalid('Repair worktree is not run-owned');
	}
	captureCandidateInventory({ worktreeDir: resolvePreflightWorktree(current), baseCommitSha: auth.baseCommitSha,
		targetTreeSha: card.binding.candidateTreeSha });
	captureCandidateInventory({ worktreeDir: realWorktree, baseCommitSha: auth.baseCommitSha,
		targetTreeSha: candidateTreeSha });
	const patch = Buffer.from(runtime.gitCli('git', ['diff-tree', '-r', '-p', '--binary',
		card.binding.candidateTreeSha, candidateTreeSha], { cwd: runtime.rootDir }));
	const baseTreeSha = String(runtime.gitCli('git', ['rev-parse', `${auth.baseCommitSha}^{tree}`],
		{ cwd: runtime.rootDir, encoding: 'utf8' })).trim();
	const projected = projectPreflightRepairTaskDelta({
		rootDir: runtime.rootDir, gitCli: runtime.gitCli, baseTreeSha, tasks: plan.tasks,
		integrationOrder: plan.integrationOrder, taskId: task.taskId, failedTreeSha: card.binding.candidateTreeSha,
		editablePaths: card.binding.editablePaths, repair: { targetTreeSha: candidateTreeSha,
			patch, patchHash: edit.patchHash, changedFiles: edit.changedPaths },
	});
	const removed = String(runtime.gitCli('git', ['diff-tree', '-r', '--diff-filter=D', '--name-only', '-z',
		card.binding.candidateTreeSha, candidateTreeSha], { cwd: runtime.rootDir, encoding: 'utf8' }))
		.split('\0').filter(Boolean);
	const proofArtifact = removed.length ? runtime.artifactStore.writeJson('reference-proof',
		requireDeletionProof({ rootDir: realWorktree, roots: auth.allowedPackages, deletedPaths: removed })) : null;
	const planHash = sha256(plan);
	return runtime.runtimeStore.transaction(() => {
		const latest = runtime.runtimeStore.getRun(current.runId);
		const latestPlan = runtime.runtimeStore.getTaskPlan(current.runId);
		if (latest.runtimeRevision !== current.runtimeRevision || !latestPlan || sha256(latestPlan) !== planHash) {
			return invalid('Preflight repair or task revision changed before selection');
		}
		captureCandidateInventory({ worktreeDir: resolvePreflightWorktree(latest), baseCommitSha: auth.baseCommitSha,
			targetTreeSha: card.binding.candidateTreeSha });
		captureCandidateInventory({ worktreeDir: realWorktree, baseCommitSha: auth.baseCommitSha,
			targetTreeSha: candidateTreeSha });
		runtime.runtimeStore.updateTaskStatus(current.runId, task.taskId, {
			targetTreeSha: projected.targetTreeSha, patchHash: projected.patchHash,
			...(plan.schemaVersion === '1.0.0' && plan.tasks.length === 1
				? { worktreeSubdir: path.relative(runRoot, realWorktree).split(path.sep).join('/') } : {}),
		});
		const reconciliationId = `repair-${card.bindingHash.slice(0, 40)}`;
		runtime.runtimeStore.saveReconciliation({
			reconciliationId, runId: current.runId, integrationOrder: [...plan.integrationOrder],
			reconciledTreeSha: candidateTreeSha, status: 'RECONCILIATION_COMPLETED',
			conflictDetails: null, reconciledAt: runtime.now().toISOString(),
		});
		const generation = Math.max(current.activeGeneration ?? 0, runtime.runtimeStore.getMaxRecordedGeneration(current.runId)) + 1;
		return runtime.transition(latest, {
			to: 'SNAPSHOT_GENERATION', eventType: 'RESUME_FROM_ESCALATION',
			causalId: `preflight-repair-applied-${card.bindingHash}`,
			updates: { activeGeneration: generation, targetTreeSha: candidateTreeSha,
				integrationWorktreePath: realWorktree, worktreePath: realWorktree,
				preflightBindingArtifact: null, blockedReason: null,
				lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_APPLIED',
					message: 'Verified repair selected; fresh review and delivery gates remain',
					metadata: { preflightRepairConsumed: true, failurePacketArtifact: card.binding.failureArtifactHash,
						editArtifact: editHash, verificationArtifact: verificationHash, proofArtifact } } },
			payload: { preflightRepairConsumed: true, taskId: task.taskId, failedTreeSha: card.binding.candidateTreeSha,
				targetTreeSha: candidateTreeSha, taskTreeSha: projected.targetTreeSha,
				editArtifact: editHash, verificationArtifact: verificationHash, proofArtifact, reconciliationId },
		});
	});
}
import { preflightRepairBudget } from './semantic-repair-accounting.ts';
