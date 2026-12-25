import { loadHostProfile } from '../host/host-profile.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { assertPinnedParentTree, readPinnedParentSelection } from './pinned-parent-closure.ts';

export type PinnedTaskRuntime = Parameters<typeof getSelectedApproval>[0] & Pick<WorkflowRuntimeLike, 'gitCli'>;

function readTaskContext(runtime: PinnedTaskRuntime, snapshot: Readonly<RuntimeState>, taskId: string, selected: boolean) {
	const state = runtime.runtimeStore.getRun(snapshot.runId);
	if (state.state !== 'EXECUTING_IMPLEMENTATION' || sha256(state) !== sha256(snapshot)) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned task context requires the current implementation state');
	}
	const approval = getSelectedApproval(runtime, state);
	const { plan, capabilityDigest, ref } = readRegisteredImplementationBinding(runtime.runtimeStore, state, runtime.now());
	const task = plan.tasks.find(entry => entry.taskId === taskId);
	const slice = plan.slices.find(entry => entry.sliceId === task?.sliceId);
	if (!task?.implementation || !slice || task.status !== (selected ? 'completed' : 'in_progress') || !task.parentTreeSha) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned task context requires a prepared task from the frozen plan');
	}
	if (selected) {
		const revision = runtime.runtimeStore.quality.getCurrentTaskRevision(state.runId, taskId);
		if (!revision || revision.status !== 'completed' || revision.executionRevision !== 0 ||
			revision.parentTreeSha !== task.parentTreeSha || revision.targetTreeSha !== task.targetTreeSha ||
			revision.patchHash !== task.patchHash || revision.taskPlanHash !== state.taskPlanHash) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned task has no matching selected revision');
		}
	}
	const profile = loadHostProfile(runtime.rootDir);
	const capability = profile.implementationRoutes?.routes.find(route => route.routeId === approval.implementationRouteId);
	if (!capability || sha256(capability) !== capabilityDigest) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned task capability differs from registration');
	}
	const secretPaths = profile.policy?.secretPaths ?? [];
	const selection = readPinnedParentSelection(runtime.runtimeStore.quality, state, plan, taskId);
	assertPinnedParentTree({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, approval, plan, taskId, secretPaths, selection });
	return {
		approval, state, plan, ref, task: { ...task, implementation: task.implementation, parentTreeSha: task.parentTreeSha,
			...(selected ? { status: 'in_progress' as const, targetTreeSha: null, patchHash: null } : {}) },
		slice, profile, capability, secretPaths, parentSelectionDigest: selection.digest,
	};
}

export function readPinnedTaskContext(runtime: PinnedTaskRuntime, snapshot: Readonly<RuntimeState>, taskId: string) {
	return readTaskContext(runtime, snapshot, taskId, false);
}

export function readSelectedPinnedTaskContext(runtime: PinnedTaskRuntime, snapshot: Readonly<RuntimeState>, taskId: string) {
	return readTaskContext(runtime, snapshot, taskId, true);
}
