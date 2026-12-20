import { z } from 'zod';
import type { fencePilotFixtureLease } from '../persistence/pilot-fixture-lease.ts';
import {
	checkMissingAuthoredFiles,
	computeWorktreeDigest,
	evaluateEvidence,
	runVerification,
} from './minimal-verification.ts';
import {
	composeCompletionValidator,
	createAcceptanceEvidenceValidator,
	type CreateAcceptanceEvidenceValidatorOptions,
} from './task-acceptance-evidence.ts';
import type { CommandExecFn } from './tool-commands.ts';

const PROPOSAL = z.strictObject({ summary: z.string().trim().min(1).max(2048) });

/** Fixture-only adapter into the task's existing deterministic acceptance checks. */
export function verifyPilotFixtureCompletion({
	proposal, fence, attemptId, task, execCli,
}: {
	proposal: unknown;
	fence: ReturnType<typeof fencePilotFixtureLease> | undefined;
	attemptId: string;
	task: CreateAcceptanceEvidenceValidatorOptions & {
		readonly runId: string;
		readonly taskId: string;
		readonly authoredPaths: readonly string[];
	};
	execCli: CommandExecFn;
}): { status: 'verified'; candidateRevision: number; candidateDigest: string }
	| { status: 'rejected'; reason: string; detail?: string } {
	if (!PROPOSAL.safeParse(proposal).success) return { status: 'rejected', reason: 'invalid-completion' };
	if (!fence?.evidenceHash || fence.candidateUncertain || fence.attemptId !== attemptId) {
		return { status: 'rejected', reason: 'unverified-fence' };
	}
	const coverage = createAcceptanceEvidenceValidator(task);
	const command = task.acceptanceEvidenceCommand;
	if (!coverage || !command?.length) return { status: 'rejected', reason: 'missing-obligation-plan' };
	const { worktreeDir, runId, taskId, authoredPaths, authoredTestPaths } = task;
	const missing = checkMissingAuthoredFiles(worktreeDir, authoredPaths, authoredTestPaths);
	if (missing) return { status: 'rejected', reason: 'missing-authored-files', detail: missing };
	const paths = [...authoredPaths, ...authoredTestPaths];
	const candidateDigest = computeWorktreeDigest(worktreeDir, paths);
	const input = { runId, taskId, worktreeDir, verificationCommands: [command], acceptanceEvidenceCommand: command };
	const result = runVerification({ execCli, runtimeStore: null, clock: Date.now, input, attempt: 1 });
	if (!result.ok) return { status: 'rejected', reason: 'verification-failed', detail: result.output };
	if (computeWorktreeDigest(worktreeDir, paths) !== candidateDigest) {
		return { status: 'rejected', reason: 'candidate-changed' };
	}
	const validator = composeCompletionValidator({
		worktreeDir, task: { authoredPaths, baseCommitSha: task.baseCommitSha },
		completionValidator: coverage, authoredPaths,
	});
	const evidence = evaluateEvidence(input, [], result, validator);
	if (evidence?.pass !== true) return { status: 'rejected', reason: 'evidence-failed', detail: evidence?.summary };
	return { status: 'verified', candidateRevision: fence.candidateRevision, candidateDigest };
}
