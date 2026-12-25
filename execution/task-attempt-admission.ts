import type { ImplementationAttemptClaimer } from '../persistence/implementation-attempts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { ExecutableTask, TaskExecutorSnapshot } from './task-executor.ts';
import { captureTaskDelta, type GitCliFn } from './task-tree-delta.ts';

export function taskAttemptAdmission({
	runId, task, worktreeDir, snapshot, claim, rootDir, gitCli, now,
}: {
	runId: string; task: ExecutableTask; worktreeDir: string; snapshot: TaskExecutorSnapshot | null;
	claim?: ImplementationAttemptClaimer;
	rootDir: string; gitCli: GitCliFn; now: () => Date;
}) {
	if (snapshot?.repairAccountingVersion !== '1.0.0') return undefined;
	const { runtimeRevision } = snapshot;
	if (runtimeRevision === undefined || !claim) {
		throw new SdlcError('POLICY_VIOLATION', 'Versioned task attempt admission is unavailable');
	}
	return (attemptId: string) => {
		const { targetTreeSha } = captureTaskDelta({ task, worktreeDir, rootDir, gitCli, rawPatchHash: true });
		const result = claim({
			runId, taskId: task.taskId, runtimeRevision, attemptId, phase: 'task', inputTree: targetTreeSha,
		}, now());
		if (result.disposition !== 'claimed') {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'An existing task attempt cannot be dispatched again');
		}
	};
}
