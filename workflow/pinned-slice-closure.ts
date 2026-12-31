import { materializeClosureTree } from '../execution/eligible-closure.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import type { ClosureRecord } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { readySliceClosure, sliceCheckpointKind, sliceObligations } from './pinned-slice-membership.ts';
import { pinnedClosureGit } from './pinned-parent-closure.ts';
import { preparePinnedEvidence, type PinnedAcceptanceRunner } from './pinned-task-acceptance.ts';
import { readSelectedPinnedTaskContext } from './pinned-task-context.ts';
import { readPinnedTaskSelection } from './pinned-task-selection.ts';
import { createRouteGitReader } from './route-base-tree.ts';

function deny(message: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', message);
}

export async function preparePinnedSliceClosure(
	runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, operationId: string,
	runner: PinnedAcceptanceRunner, signal: AbortSignal,
): Promise<ClosureRecord | null> {
	const { runtimeStore: store, rootDir, gitCli, now, artifactStore, frozenRouteWorkspace } = runtime;
	const { runId, taskPlanHash, approvedSpecHash } = snapshot;
	if (!(store instanceof RuntimeStore) || !snapshot.taskPlanFrozen || !taskPlanHash || !approvedSpecHash) {
		return deny('Pinned slice closure requires a frozen run');
	}
	const pinned = { runtimeStore: store, rootDir, gitCli, now, artifactStore, frozenRouteWorkspace };
	const selected = readPinnedTaskSelection(pinned, snapshot, operationId);
	const { plan, slice, task, secretPaths } = readSelectedPinnedTaskContext(pinned, snapshot, selected.taskId);
	const sliceId = slice.sliceId;
	const tasks = readySliceClosure(plan, sliceId, selected.taskId);
	if (!tasks || !selected.patchHash || !selected.targetTreeSha) return null;
	const baseTreeSha = createRouteGitReader(rootDir, gitCli)(
		['rev-parse', '--verify', `${plan.baseCommitSha}^{tree}`],
	).toString('ascii').trim();
	const treeSha = materializeClosureTree({ baseTreeSha, tasks, rootDir, gitCli: pinnedClosureGit(gitCli) });
	if (treeSha !== selected.targetTreeSha) return deny('Pinned slice replay differs from the selected tree');
	const { quality } = store;
	const selectedHash = sha256(selected);
	const selectedRevisions = tasks.map(task => {
		const revision = task.taskId === selected.taskId ? selected : quality.getCurrentTaskRevision(runId, task.taskId);
		if (revision?.status !== 'completed' || !revision.patchHash) return deny('Pinned slice is missing its selected task delta');
		return { taskId: revision.taskId, executionRevision: revision.executionRevision, patchHash: revision.patchHash };
	});
	const revisionSetHash = sha256(selectedRevisions);
	const checkpointId = `pinned-slice-${sha256({ sliceId, selectedHash }).slice(0, 40)}`;
	const checkpointKind = sliceCheckpointKind(slice.kind);
	const obligations = sliceObligations(plan, sliceId, plan.evidenceObligations);
	const expectedStatus = checkpointKind === 'enabling' ? 'verified' : 'reviewing';
	const assertCurrent = () => {
		signal.throwIfAborted();
		if (sha256(readPinnedTaskSelection(pinned, snapshot, operationId)) !== selectedHash) {
			deny('Pinned slice selection changed before checkpoint publication');
		}
	};
	const previous = quality.getClosure(runId, checkpointId, selected.executionRevision);
	const evidence = preparePinnedEvidence({
		runtime, snapshot, plan, treeSha, registryId: checkpointId, obligations, targetPackage: task.targetPackage,
		secretPaths, runner, signal, assertCurrent, requireExisting: previous !== null,
		bind: sourceHash => ({
			runId, approvedSpecHash, taskPlanHash, qualityPolicyHash: plan.qualityPolicyHash, checkpointId, checkpointKind,
			ownerId: sliceId, treeSha, baseCommitSha: plan.baseCommitSha, candidateRevision: selected.executionRevision,
			revisionSetHash, preparationHash: sha256({ sourceHash, selectedHash }),
		}),
	});
	const ownIds = new Set(tasks.filter(task => task.sliceId === sliceId).map(task => task.taskId));
	const commandReceipts = tasks.flatMap(task => {
		if (!ownIds.has(task.taskId)) return [];
		const revision = task.taskId === selected.taskId ? selected : quality.getCurrentTaskRevision(runId, task.taskId);
		const hashes = (revision?.receiptHashes ?? []).filter(hash => quality.getVerificationReceipt(runId, hash) !== null);
		if (hashes.length !== 1) return deny('Pinned slice requires the selected verification command receipt');
		return hashes;
	});
	if (commandReceipts.length !== ownIds.size) return deny('Pinned slice requires the selected verification command receipt');
	const hashes = previous?.receiptHashes ?? (obligations.length ? await evidence.collect() : commandReceipts);
	return store.transaction(() => {
		evidence.observeSource();
		if (obligations.length) evidence.assertReceipts(hashes);
		else if (sha256(hashes) !== sha256(commandReceipts)) return deny('Pinned slice command receipt changed');
		const closure: ClosureRecord = {
			schemaVersion: '1.0.0', binding: evidence.binding, selectedRevisions,
			registryId: checkpointId, status: expectedStatus, receiptHashes: hashes, reviewOperationIds: [],
		};
		const current = quality.getClosure(runId, checkpointId, selected.executionRevision);
		if (current) {
			if (sha256(current) !== sha256(closure)) return deny('Pinned slice closure is stale or already reviewed');
			return current;
		}
		return quality.saveClosure(closure);
	});
}
