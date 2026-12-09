import path from 'node:path';
import type { ExecutableTask } from '../execution/task-executor.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { sha256, type RuntimeState, type TaskPlan } from '../policy/contracts.ts';
import type { ClosureRecord, TaskRevision } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { runCheckpointQaCritic } from '../review/qa-checkpoint.ts';
import { rebuildCorrectedFinal } from './corrected-final-checkpoint.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import type { createTaskQualitySession } from './task-quality-session.ts';

export async function rebuildQualityCorrectionClosures({
	runtime, snapshot, plan, tasks, revisions, correctionId, session,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
	plan: Extract<TaskPlan, { schemaVersion: '2.0.0' }>;
	tasks: ExecutableTask[];
	revisions: ReadonlyMap<string, TaskRevision>;
	correctionId: string;
	session: NonNullable<ReturnType<typeof createTaskQualitySession>>;
}): Promise<ClosureRecord[]> {
	if (!plan.slices) throw new SdlcError('TASK_PLAN_INVALID', 'Correction quality slices missing');
	const quality = runtime.runtimeStore.quality;
	const rebuilt: ClosureRecord[] = [];
	const affectedClosures = quality.listClosures(snapshot.runId).filter(closure =>
		closure.status === 'invalidated' && closure.binding.checkpointKind !== 'final');
	for (const slice of plan.slices) {
		if (!affectedClosures.some(closure => closure.binding.ownerId === slice.sliceId)) continue;
		const closure = await session.prepareSlice(slice.sliceId, { ...plan, tasks });
		if (slice.kind !== 'enabling') {
			const registration = quality.getWorktree(snapshot.runId, closure.registryId);
			if (!registration) throw new SdlcError('INVALID_CONTRACT', 'Corrected checkpoint registry missing');
			const reviewSnapshot = { ...snapshot, qualityPolicy: session.policy,
				qualityCheckpointId: closure.binding.checkpointId, qualityCheckpointKind: 'slice' as const,
				qualityCheckpointSliceId: slice.sliceId, qualityCheckpointTreeSha: closure.binding.treeSha,
				qualityCheckpointBindingHash: sha256(closure.binding) };
			const result = await runCheckpointQaCritic({
				runtime, snapshot: reviewSnapshot,
				context: { plan, policy: session.policy, closure,
					worktreeDir: path.join(liveRunRoot(runtime.rootDir), snapshot.runId, registration.relativePath) },
			});
			if (result.hasP1 || !['PASS', 'SKIP'].includes(result.status)) {
				throw new SdlcError('POLICY_VIOLATION', 'Corrected slice still lacks accepted adequacy');
			}
			quality.saveStagedClosure(correctionId, { ...closure, status: 'accepted' });
		}
		rebuilt.push(closure);
	}
	const correction = quality.getCorrection(snapshot.runId, correctionId);
	if ((correction && 'source' in correction && correction.source === 'preflight') ||
		quality.listClosures(snapshot.runId).some(closure => closure.status === 'invalidated' &&
			closure.binding.checkpointKind === 'final')) {
		rebuilt.push(await rebuildCorrectedFinal({ runtime, snapshot, plan, tasks, revisions, correctionId }));
	}
	return rebuilt;
}
