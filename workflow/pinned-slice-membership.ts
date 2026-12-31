import { sliceClosureTasks, type ClosurePlan, type ClosureTask } from '../execution/eligible-closure.ts';

export function ownSliceTasks(plan: ClosurePlan, sliceId: string): ClosureTask[] {
	const ids = new Set(plan.tasks.filter(task => task.sliceId === sliceId).map(task => task.taskId));
	return sliceClosureTasks(plan, sliceId).filter(task => ids.has(task.taskId));
}

/** The tasks whose deltas the slice replays, once every task in the slice is completed. */
export function readySliceClosure(plan: ClosurePlan, sliceId: string, selectedTaskId: string): ClosureTask[] | null {
	const own = ownSliceTasks(plan, sliceId);
	if (!own.some(task => task.taskId === selectedTaskId) || !own.every(task => task.status === 'completed')) return null;
	const tasks = sliceClosureTasks(plan, sliceId);
	if (!tasks.every(task => task.status === 'completed') || tasks.at(-1)?.taskId !== selectedTaskId) return null;
	return tasks;
}

export function sliceObligations<T extends { readonly owner: { readonly kind: string; readonly id: string } }>(
	plan: ClosurePlan, sliceId: string, obligations: readonly T[],
): T[] {
	const members = new Set(ownSliceTasks(plan, sliceId).map(task => task.taskId));
	return obligations.filter(entry =>
		(entry.owner.kind === 'slice' && entry.owner.id === sliceId) ||
		(entry.owner.kind === 'task' && members.has(entry.owner.id)));
}

export function sliceCheckpointKind(kind: string): 'enabling' | 'slice' {
	return kind === 'enabling' ? 'enabling' : 'slice';
}

export function afterSlicePass(tasks: readonly { readonly status?: string }[]): 'continue' | 'preflight' {
	return tasks.every(task => task.status === 'completed') ? 'preflight' : 'continue';
}

type LiveRevision = {
	readonly status?: string;
	readonly executionRevision?: number;
	readonly patchHash?: string | null;
	readonly parentTreeSha?: string | null;
	readonly targetTreeSha?: string | null;
};

/** True when the stored revisions are exactly the slice closure, and the closing tree is the candidate. */
export function sliceRevisionsAlign(
	plan: ClosurePlan, sliceId: string,
	revisions: readonly { readonly taskId: string; readonly executionRevision: number; readonly patchHash: string }[],
	live: (taskId: string) => LiveRevision | null | undefined, treeSha: string,
): boolean {
	const required = sliceClosureTasks(plan, sliceId);
	const closing = revisions.at(-1);
	if (!closing || revisions.length !== required.length) return false;
	return required.every((task, index) => {
		const revision = revisions[index];
		const current = revision ? live(revision.taskId) : null;
		return Boolean(revision && current && task.taskId === revision.taskId && current.status === 'completed' &&
			current.executionRevision === revision.executionRevision && current.patchHash === revision.patchHash &&
			current.parentTreeSha === task.parentTreeSha && current.patchHash === task.patchHash &&
			(revision.taskId === closing.taskId ? current.targetTreeSha === treeSha && task.targetTreeSha === treeSha :
				current.targetTreeSha === task.targetTreeSha));
	});
}
