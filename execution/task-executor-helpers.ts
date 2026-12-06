import { createEvent } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { captureTaskDelta } from './task-tree-delta.ts';
import type { ExecutableTask, TaskExecutor, TaskExecutorSnapshot } from './task-executor.ts';

export async function finishTaskExecution(executor: TaskExecutor, p: {
	runId: string;
	task: ExecutableTask;
	worktreeDir: string;
	parentTreeSha: string;
	snapshot: TaskExecutorSnapshot | null;
	acceptEmptyDelta: boolean;
	rawPatchHash?: boolean;
}): Promise<ExecutableTask> {
	const { runId, task, worktreeDir, parentTreeSha, snapshot, acceptEmptyDelta } = p;
	const delta = captureTaskDelta({ task, worktreeDir, rootDir: executor.rootDir, gitCli: executor.gitCli, rawPatchHash: p.rawPatchHash });
	if (!acceptEmptyDelta && delta.targetTreeSha === parentTreeSha) {
		executor.runtimeStore.updateTaskStatus(runId, task.taskId, { status: 'failed' });
		throw new SdlcError('TASK_EXECUTION_FAILED', `Implementer produced no file changes for task ${task.taskId}`, {
			taskId: task.taskId,
		});
	}
	task.targetTreeSha = delta.targetTreeSha;
	task.patchHash = delta.patchHash;
	task.status = 'completed';
	executor.runtimeStore.updateTaskStatus(runId, task.taskId, {
		status: 'completed', parentTreeSha, targetTreeSha: delta.targetTreeSha, patchHash: delta.patchHash,
	});
	const hasCompleted = executor.runtimeStore.listEvents(runId)
		.some((e) => e.eventType === 'TASK_COMPLETED' && e.payload?.taskId === task.taskId);
	if (!hasCompleted) {
		executor.runtimeStore.appendEvent(createEvent({
			eventType: 'TASK_COMPLETED', runId, runtimeRevision: snapshot?.runtimeRevision ?? 0,
			causalId: `complete-task-${task.taskId}`,
			payload: { taskId: task.taskId, targetTreeSha: delta.targetTreeSha, patchHash: delta.patchHash },
			now: executor.runtime?.now ? executor.runtime.now() : new Date(),
		}));
		if (executor.onBoundary) await executor.onBoundary('task_completed_transition_recorded', { runId, taskId: task.taskId });
	}
	return task;
}
