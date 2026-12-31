import { eligibleParentTasks, type ClosurePlan } from '../execution/eligible-closure.ts';
import { SdlcError } from '../policy/errors.ts';

export interface PinnedSequencePlan {
	readonly tasks: readonly {
		readonly taskId: string;
		readonly sliceId?: string | null;
		readonly dependsOn?: readonly string[];
	}[];
	readonly slices: readonly { readonly sliceId: string; readonly dependsOn?: readonly string[] }[];
	readonly integrationOrder: readonly string[];
}

export interface PinnedSequenceStep {
	readonly taskId: string;
	readonly sliceId: string;
	readonly predecessorIds: readonly string[];
	readonly firstSegment: boolean;
	readonly closesSlice: boolean;
}

function stop(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned Codex candidate qualification cannot proceed', { reason });
}

function taskOf(plan: PinnedSequencePlan, taskId: string) {
	return plan.tasks.find(entry => entry.taskId === taskId) ?? null;
}

function sliceOf(plan: PinnedSequencePlan, sliceId: string) {
	return plan.slices.find(entry => entry.sliceId === sliceId) ?? null;
}

/** The first task still has no task or slice dependency. Later tasks are chosen from integration order. */
export function assertPinnedSequenceStart(plan: PinnedSequencePlan): void {
	const taskId = plan.integrationOrder[0];
	const task = taskId ? taskOf(plan, taskId) : null;
	const slice = task?.sliceId ? sliceOf(plan, task.sliceId) : null;
	if (!task?.sliceId || !slice || (task.dependsOn?.length ?? 0) > 0 || (slice.dependsOn?.length ?? 0) > 0) {
		stop('PINNED_FIRST_TASK_REQUIRED');
	}
}

/** Fields the closure walker reads. Store plans and sequence plans both satisfy this shape. */
type PinnedClosureSource = {
	readonly integrationOrder: readonly string[];
	readonly slices?: readonly {
		readonly sliceId: string;
		readonly kind?: string;
		readonly dependsOn?: readonly string[];
	}[];
	readonly tasks: readonly {
		readonly taskId: string;
		readonly sliceId?: string | null;
		readonly dependsOn?: readonly string[];
		readonly pathPrefixes?: readonly string[];
		readonly authoredPaths?: readonly string[];
		readonly generatedOutputs?: readonly string[] | null;
		readonly removedPaths?: readonly string[] | null;
		readonly status?: string;
		readonly parentTreeSha?: string | null;
		readonly targetTreeSha?: string | null;
		readonly patchHash?: string | null;
	}[];
};

function sliceKind(kind: string | undefined): 'enabling' | 'vertical' | 'activation' {
	return kind === 'enabling' || kind === 'activation' ? kind : 'vertical';
}

function present(values: readonly string[] | null | undefined): readonly string[] | undefined {
	return values ?? undefined;
}

/** Copies containment fields so a later replay stays inside each task's authored paths. */
export function pinnedClosurePlan(plan: PinnedClosureSource): ClosurePlan {
	return {
		integrationOrder: plan.integrationOrder,
		slices: (plan.slices ?? []).map(slice => ({
			sliceId: slice.sliceId, kind: sliceKind(slice.kind), dependsOn: slice.dependsOn ?? [],
		})),
		tasks: plan.tasks.map(task => ({
			taskId: task.taskId, sliceId: task.sliceId ?? null, dependsOn: task.dependsOn ?? [],
			pathPrefixes: task.pathPrefixes ?? [], authoredPaths: present(task.authoredPaths),
			generatedOutputs: present(task.generatedOutputs), removedPaths: present(task.removedPaths),
			status: task.status, parentTreeSha: task.parentTreeSha, targetTreeSha: task.targetTreeSha,
			patchHash: task.patchHash,
		})),
	};
}

export function pinnedSequencePlan(plan: PinnedClosureSource): PinnedSequencePlan {
	return {
		integrationOrder: plan.integrationOrder,
		slices: (plan.slices ?? []).map(slice => ({ sliceId: slice.sliceId, dependsOn: slice.dependsOn ?? [] })),
		tasks: plan.tasks.map(task => ({ taskId: task.taskId, sliceId: task.sliceId, dependsOn: task.dependsOn ?? [] })),
	};
}

function members(plan: PinnedSequencePlan, sliceId: string) {
	const ids = new Set(plan.tasks.filter(entry => entry.sliceId === sliceId).map(entry => entry.taskId));
	return plan.integrationOrder.filter(taskId => ids.has(taskId));
}

function stepFor(plan: PinnedSequencePlan, taskId: string, selected: (taskId: string) => boolean): PinnedSequenceStep {
	const task = taskOf(plan, taskId);
	const sliceId = task?.sliceId;
	if (!task || !sliceId || !sliceOf(plan, sliceId)) stop('PINNED_SEQUENCE_BLOCKED');
	const predecessorIds = eligibleParentTasks(pinnedClosurePlan(plan), taskId).map(entry => entry.taskId);
	const sliceTasks = members(plan, sliceId);
	return {
		taskId, sliceId, predecessorIds, firstSegment: plan.integrationOrder[0] === taskId,
		closesSlice: sliceTasks.at(-1) === taskId && sliceTasks.every(id => id === taskId || selected(id)),
	};
}

export async function deliverPinnedTaskSequence<S>(input: {
	plan: PinnedSequencePlan;
	state: string;
	current: S;
	selected(taskId: string): boolean;
	phase(step: PinnedSequenceStep): 'fresh' | 'recover';
	parentTree(step: PinnedSequenceStep): string;
	admit(step: PinnedSequenceStep, inputTree: string): Promise<void>;
	baseline(step: PinnedSequenceStep, inputTree: string): Promise<void>;
	hostPreflight(): Promise<'stop' | 'continue'>;
	fail(step: PinnedSequenceStep, error: unknown): Promise<S>;
	run(step: PinnedSequenceStep & { readonly inputTree: string }): Promise<{ selected: boolean; handoff: boolean; snapshot: S }>;
	settle(step: PinnedSequenceStep): Promise<{ handoff: boolean; snapshot: S }>;
}): Promise<S | null> {
	if (input.state !== 'EXECUTING_IMPLEMENTATION') return null;
	assertPinnedSequenceStart(input.plan);
	let snapshot = input.current;
	for (const taskId of input.plan.integrationOrder) {
		const step = stepFor(input.plan, taskId, input.selected);
		if (input.selected(taskId)) {
			if (step.closesSlice) {
				const settled = await input.settle(step);
				snapshot = settled.snapshot;
				if (settled.handoff) return snapshot;
			}
			continue;
		}
		if (step.predecessorIds.some(id => !input.selected(id))) stop('PINNED_SEQUENCE_BLOCKED');
		const inputTree = input.parentTree(step);
		if (input.phase(step) === 'fresh') {
			await input.admit(step, inputTree);
			try {
				await input.baseline(step, inputTree);
				if (step.firstSegment && await input.hostPreflight() === 'stop') return snapshot;
			} catch (error) {
				return input.fail(step, error);
			}
		}
		const outcome = await input.run({ ...step, inputTree });
		snapshot = outcome.snapshot;
		if (!outcome.selected || outcome.handoff) return snapshot;
	}
	return snapshot;
}
