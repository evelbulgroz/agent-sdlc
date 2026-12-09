import fs from 'node:fs';
import path from 'node:path';
import type { PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { finalPreparationHook } from '../execution/verification-preparation.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { assertTaskPlanHash, sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { executePreflightVerifier } from '../review/verifier.ts';
import { getAndValidateAuthorization, type WorkflowRuntimeLike } from './node-helpers.ts';

function invalid(message: string): never {
	throw new SdlcError('POLICY_VIOLATION', message);
}

/**
 * Reruns the approved command and canonical integration verifier on the captured tree.
 * A passing result is evidence only; quality and delivery gates still apply.
 */
export async function verifyPreflightRepair({
	runtime, snapshot,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
}): Promise<{ readonly snapshot: Readonly<RuntimeState>; readonly passed: boolean; readonly evidenceArtifact: string }> {
	const current = runtime.runtimeStore.getRun(snapshot.runId);
	const metadata = current.lastError?.metadata;
	const rawCard = metadata?.preflightRepairCard;
	const editArtifact = metadata?.preflightRepairEditArtifact;
	const worktreeDir = metadata?.preflightRepairWorktreePath;
	if (current.runtimeRevision !== snapshot.runtimeRevision || current.state !== 'ESCALATED' ||
		current.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' ||
		metadata?.preflightRepairStarted !== true || metadata.preflightRepairVerificationStarted === true ||
		!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard) ||
		typeof editArtifact !== 'string' || typeof worktreeDir !== 'string') {
		return invalid('Preflight repair verification is stale or already started');
	}
	const card = rawCard as PreflightRepairCard;
	const edit = runtime.artifactStore.readJson(editArtifact);
	const candidateTreeSha = edit.candidateTreeSha;
	if (!card.binding || card.bindingHash !== sha256(card.binding) ||
		card.binding.runId !== current.runId || edit.bindingHash !== card.bindingHash ||
		edit.originalFailureArtifactHash !== card.binding.failureArtifactHash ||
		edit.failedCandidateTreeSha !== card.binding.candidateTreeSha ||
		edit.executionStatus !== 'completed' || typeof candidateTreeSha !== 'string' ||
		!/^[a-f0-9]{40}$/.test(candidateTreeSha) || candidateTreeSha === card.binding.candidateTreeSha) {
		return invalid('Captured repair evidence does not match the consumed approval');
	}
	const parent = fs.realpathSync(path.join(liveRunRoot(runtime.rootDir), current.runId, 'worktrees'));
	const realWorktree = fs.realpathSync(worktreeDir);
	if (path.dirname(realWorktree) !== parent || !path.basename(realWorktree).startsWith('preflight-repair-')) {
		return invalid('Repair verification worktree is not run-owned');
	}
	const auth = getAndValidateAuthorization(runtime, current);
	const plan = runtime.runtimeStore.getTaskPlan(current.runId);
	if (!plan || current.taskPlanFrozen !== true) return invalid('Repair verification requires a frozen plan');
	assertTaskPlanHash(plan, current.taskPlanHash);
	const profile = loadHostProfile(realWorktree);
	const argv = profile.verify.argv.map((token) => token.replaceAll('{baseSha}', auth.baseCommitSha));
	if (JSON.stringify(argv) !== JSON.stringify(card.binding.failedArgv)) {
		return invalid('The integration verification command changed after approval');
	}
	const inspect = () => captureCandidateInventory({
		worktreeDir: realWorktree, baseCommitSha: auth.baseCommitSha, targetTreeSha: candidateTreeSha,
	});
	inspect();
	const started = runtime.runtimeStore.transaction(() => {
		const latest = runtime.runtimeStore.getRun(current.runId);
		if (latest.runtimeRevision !== current.runtimeRevision ||
			latest.lastError?.metadata?.preflightRepairVerificationStarted === true) {
			return invalid('Preflight repair verification is stale or already started');
		}
		return runtime.transition(latest, {
			to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-repair-verification-${card.bindingHash}`,
			updates: { lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
				message: 'Captured repair verification started; interruption requires adjudication',
				metadata: { ...metadata, preflightRepairVerificationStarted: true } } },
			payload: { bindingHash: card.bindingHash, candidateTreeSha, editArtifact },
		});
	});
	const prepare = finalPreparationHook({
		runId: started.runId, runtimeRevision: started.runtimeRevision, worktreeDir: realWorktree,
		execCli: runtime.execCli, planTasks: plan.tasks,
		authorizedPolicyHash: auth.preparationPolicyHash, frozenSelectionHash: started.preparationSelectionHash,
		artifactStore: runtime.artifactStore, runtimeStore: runtime.runtimeStore, now: () => runtime.now(),
	});
	const verify = () => executePreflightVerifier({
		runId: started.runId, generation: started.activeGeneration ?? 0, worktreeDir: realWorktree,
		profile, baseCommitSha: auth.baseCommitSha, targetTreeSha: candidateTreeSha,
		targetPaths: auth.allowedPathPrefixes, allowedPackages: auth.allowedPackages,
		candidateWorkspace: auth.candidateWorkspace, candidateCoverage: auth.candidateCoverage,
		execCli: runtime.execCli, artifactStore: runtime.artifactStore, prepare,
	});
	let passed = false;
	let result: Record<string, unknown>;
	const first = await verify();
	inspect();
	if (first.status === 'FAIL') {
		result = { stage: 'failed-command', failureArtifact: first.outputArtifact,
			candidateVerification: first.candidateVerification ?? null };
	} else {
		const verification = await verify();
		inspect();
		passed = verification.status === 'PASS';
		result = verification.status === 'PASS'
			? { stage: 'integration', binding: verification.binding, preflightResultHash: verification.preflightResultHash }
			: { stage: 'integration', failureArtifact: verification.outputArtifact,
				candidateVerification: verification.candidateVerification ?? null };
	}
	const evidenceArtifact = runtime.artifactStore.writeJson('preflight-repair-verification', {
		bindingHash: card.bindingHash, editArtifact, originalFailureArtifactHash: card.binding.failureArtifactHash,
		candidateTreeSha, failedArgv: card.binding.failedArgv, passed, ...result,
	});
	const recorded = runtime.transition(started, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-repair-verified-${card.bindingHash}`,
		updates: { lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
			message: passed ? 'Repair verified; reconciliation and quality gates are required' : 'Repair verification failed',
			metadata: { ...started.lastError?.metadata, preflightRepairVerificationArtifact: evidenceArtifact } } },
		payload: { bindingHash: card.bindingHash, candidateTreeSha, evidenceArtifact, passed },
	});
	return { snapshot: recorded, passed, evidenceArtifact };
}
