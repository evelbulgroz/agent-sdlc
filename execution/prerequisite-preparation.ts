import { loadHostProfileOrFallback } from '../host/host-profile.ts';
import {
	assertPreparationSelectionBinding,
	freezePreparationSelection,
	validatePreparationPolicy,
	type PreparationPlan,
	type PreparationPlanStep,
} from '../host/verification-preparation.ts';
import { clampPreparationTimeout } from './host-command-environment.ts';
import { runIsolatedPrerequisite } from './isolated-prerequisites.ts';
import { snapshotPreparationWorktree } from './preparation-worktree-snapshot.ts';
import {
	digestPreparationSources,
	type PreparationEvidence,
	type PreparationStepEvidence,
	type PrepareForVerificationInput,
	type RunPreparationInput,
	type RunPreparationResult,
} from './verification-preparation.ts';

function revalidate(input: PrepareForVerificationInput): ReturnType<typeof loadHostProfileOrFallback> {
	const profile = loadHostProfileOrFallback(input.worktreeDir);
	freezePreparationSelection(profile, input.authorizedPolicyHash, input.planTasks);
	assertPreparationSelectionBinding(profile.verificationPreparation, input.planTasks, input.frozenSelectionHash);
	validatePreparationPolicy({ profile, rootDir: input.worktreeDir });
	return profile;
}

/** Runs selected builds first, then isolated prerequisites, emitting one combined preparation result. */
export function runPreparationWithPrerequisites(
	input: PrepareForVerificationInput,
	plan: PreparationPlan,
	runBuilds: (input: RunPreparationInput) => RunPreparationResult,
): RunPreparationResult {
	if (!input.authorizedPolicyHash || !plan.selectionHash || !plan.prerequisites?.length) {
		throw new Error('Prerequisite preparation requires a frozen policy and selection');
	}
	const prerequisites = plan.prerequisites;
	const steps: PreparationPlanStep[] = [...plan.steps, ...prerequisites.map((step) => ({
		id: step.id, packagePath: step.packagePath, argv: step.argv, outputPathPrefixes: step.outputPathPrefixes,
	}))];
	const builds = runBuilds({
		...input, recordEvidence: undefined, steps: plan.steps,
		preparationPolicyHash: input.authorizedPolicyHash, selectionHash: plan.selectionHash,
	});
	if (!builds.ok) {
		if (builds.evidence) input.recordEvidence?.(builds.evidence);
		return { ...builds, steps };
	}
	const outputs = steps.flatMap((step) => step.outputPathPrefixes.map((entry) =>
		step.packagePath === '.' ? entry : `${step.packagePath}/${entry}`));
	const records: PreparationStepEvidence[] = [...(builds.evidence?.steps ?? [])];
	const clock = input.clock ?? Date.now;
	let candidateDigest: string;
	try {
		candidateDigest = digestPreparationSources(snapshotPreparationWorktree(input.worktreeDir, outputs));
	} catch {
		candidateDigest = digestPreparationSources(new Map());
		const failure: PreparationEvidence['failure'] = { stepId: prerequisites[0]?.id ?? '', reason: 'sandbox-unavailable' };
		const evidence: PreparationEvidence = {
			schemaVersion: '1.0.0', runId: input.runId, taskId: input.taskId, worktreeDir: input.worktreeDir,
			preparationPolicyHash: input.authorizedPolicyHash, selectionHash: plan.selectionHash,
			candidateDigest, snapshotKind: 'whole-worktree', status: 'failed', steps: records, failure,
			purpose: input.purpose ?? 'verification',
		};
		input.recordEvidence?.(evidence);
		return { ok: false, reason: failure.reason, output: 'Unable to snapshot the candidate worktree', evidence, steps };
	}
	const finish = (failure: PreparationEvidence['failure'], cause?: string): RunPreparationResult => {
		const evidence: PreparationEvidence = {
			schemaVersion: '1.0.0', runId: input.runId, taskId: input.taskId, worktreeDir: input.worktreeDir,
			preparationPolicyHash: input.authorizedPolicyHash ?? '', selectionHash: plan.selectionHash ?? '',
			candidateDigest, snapshotKind: 'whole-worktree', status: failure ? 'failed' : 'passed',
			steps: Object.freeze([...records]), failure, purpose: input.purpose ?? 'verification',
		};
		input.recordEvidence?.(evidence);
		return {
			ok: !failure, reason: failure?.reason ?? null,
			output: failure ? `Isolated prerequisite '${failure.stepId}' failed: ${failure.reason}${cause ? ` (${cause})` : ''}` : '',
			evidence, steps,
		};
	};
	for (const step of prerequisites) {
		const startedAt = new Date(clock()).toISOString();
		const budget = clampPreparationTimeout(input.timeoutMs ?? 15 * 60 * 1000, input.remainingMs);
		if (budget === null) {
			records.push({
				id: step.id, argv: [...step.argv], exitCode: null, signal: null,
				startedAt, completedAt: new Date(clock()).toISOString(), outputsVerified: false,
			});
			return finish({ stepId: step.id, reason: 'timeout' });
		}
		const profile = revalidate(input);
		const ran = runIsolatedPrerequisite({
			worktreeDir: input.worktreeDir, step, secretPaths: profile.policy?.secretPaths ?? [], timeoutMs: budget,
		});
		records.push({
			id: step.id, argv: [...step.argv], exitCode: ran.exitCode, signal: ran.signal,
			startedAt, completedAt: new Date(clock()).toISOString(), outputsVerified: !ran.reason,
		});
		if (ran.reason) return finish({ stepId: step.id, reason: ran.reason, ...(ran.paths ? { paths: ran.paths } : {}) }, ran.cause);
	}
	revalidate(input);
	return finish(null);
}
