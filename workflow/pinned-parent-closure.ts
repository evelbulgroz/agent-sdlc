import { execFileSync } from 'node:child_process';
import {
	eligibleParentTasks, materializeClosureTree, predecessorSliceIds, sliceClosureTasks,
} from '../execution/eligible-closure.ts';
import type { QualityRecords } from '../persistence/quality-records.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import type { ClosureRecord, TaskRevision } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import type { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { GitCliFn } from './git-manager.ts';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';
import { createRouteGitReader } from './route-base-tree.ts';

type Registration = ReturnType<typeof readRegisteredImplementationBinding>;
type Quality = Pick<QualityRecords, 'getCurrentTaskRevision' | 'hasIncompleteCorrection' | 'listClosures' |
	'getVerificationReceipt' | 'getReceiptByHash'>;

function deny(reason: string, taskId: string): never {
	throw new SdlcError('POLICY_VIOLATION', 'Pinned task parent is not an eligible selected closure', { reason, taskId });
}

export function readPinnedParentSelection(
	quality: Quality, state: Readonly<RuntimeState>, plan: Registration['plan'], taskId: string,
) {
	const task = plan.tasks.find(entry => entry.taskId === taskId);
	if (!task?.sliceId || !task.parentTreeSha || !state.taskPlanHash || !state.approvedSpecHash ||
		quality.hasIncompleteCorrection(state.runId)) return deny('PARENT_SELECTION_UNAVAILABLE', taskId);
	const selected = new Map<string, TaskRevision & { patchHash: string; targetTreeSha: string }>();
	const proof = (ids: readonly string[]) => ids.map(id => {
		const revision = selected.get(id);
		if (!revision) return deny('PARENT_REVISION_NOT_SELECTED', taskId);
		return { taskId: id, executionRevision: revision.executionRevision, patchHash: revision.patchHash };
	});
	const predecessorIds = (owner: string) => eligibleParentTasks(plan, owner).map(entry => entry.taskId);
	for (const id of predecessorIds(taskId)) {
		const revision = quality.getCurrentTaskRevision(state.runId, id);
		if (revision?.status !== 'completed' || revision.runId !== state.runId || revision.taskId !== id ||
			revision.taskPlanHash !== state.taskPlanHash || !revision.patchHash || !revision.targetTreeSha ||
			revision.parentRevisionSetHash !== sha256(proof(predecessorIds(id)))) {
			return deny('PARENT_REVISION_NOT_SELECTED', taskId);
		}
		const command = plan.tasks.find(entry => entry.taskId === id)?.verificationCommand;
		let verified = false;
		for (const hash of revision.receiptHashes) {
			const receipt = quality.getVerificationReceipt(state.runId, hash);
			if (receipt) {
				if (receipt.taskId !== id || receipt.executionRevision !== revision.executionRevision ||
					receipt.treeSha !== revision.targetTreeSha || !command || sha256(receipt.command) !== sha256(command)) {
					return deny('PARENT_RECEIPT_INVALID', taskId);
				}
				verified = true;
			} else if (quality.getReceiptByHash(state.runId, hash)?.status !== 'passed') {
				return deny('PARENT_RECEIPT_INVALID', taskId);
			}
		}
		if (!verified) return deny('PARENT_RECEIPT_INVALID', taskId);
		selected.set(id, { ...revision, patchHash: revision.patchHash, targetTreeSha: revision.targetTreeSha });
	}
	const sliceIds = predecessorSliceIds(plan, task.sliceId);
	const closures = sliceIds.length ? quality.listClosures(state.runId) : [];
	const requiredClosures: ClosureRecord[] = [];
	for (const sliceId of sliceIds) {
		const enabling = plan.slices.find(slice => slice.sliceId === sliceId)?.kind === 'enabling';
		const revisions = proof(sliceClosureTasks(plan, sliceId).map(entry => entry.taskId));
		const digest = sha256(revisions);
		const matches = closures.filter(record => record.binding.ownerId === sliceId &&
			record.binding.checkpointKind === (enabling ? 'enabling' : 'slice') &&
			record.status === (enabling ? 'verified' : 'accepted') && record.binding.runId === state.runId &&
			record.binding.taskPlanHash === state.taskPlanHash && record.binding.approvedSpecHash === state.approvedSpecHash &&
			record.binding.qualityPolicyHash === plan.qualityPolicyHash && record.binding.baseCommitSha === plan.baseCommitSha &&
			record.binding.revisionSetHash === digest && sha256(record.selectedRevisions) === digest);
		const [closure] = matches;
		if (matches.length !== 1 || !closure.receiptHashes.length || closure.receiptHashes.some(hash => {
			const receipt = quality.getReceiptByHash(state.runId, hash);
			return receipt ? receipt.status !== 'passed' || receipt.bindingHash !== sha256(closure.binding) :
				!revisions.some(({ taskId }) => selected.get(taskId)?.receiptHashes.includes(hash)) ||
				!quality.getVerificationReceipt(state.runId, hash);
		})) return deny('PARENT_SLICE_NOT_ELIGIBLE', taskId);
		requiredClosures.push(closure);
	}
	const revisions = [...selected.values()];
	return { revisions, closures: requiredClosures, digest: sha256({ parentTree: task.parentTreeSha, revisions, closures: requiredClosures }) };
}

export function pinnedClosureGit(gitCli: GitCliFn): GitCliFn {
	return (command, args, options) => {
		const env = options?.env;
		return gitCli(command, ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.splitIndex=false',
			'-c', 'core.sparseCheckout=false', '-c', 'index.sparse=false', ...args,
			...(args[0] === 'diff-tree' ? ['--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '--no-color', '-O/dev/null', '--'] : [])],
		{ ...options, timeout: 5000, env: { ...process.env, ...(typeof env === 'object' && env), GIT_NO_LAZY_FETCH: '1' } });
	};
}

export function assertPinnedParentTree({
	rootDir, gitCli = execFileSync, plan, approval, secretPaths, taskId, selection,
}: {
	rootDir: string; gitCli?: GitCliFn; plan: Registration['plan']; approval: Registration['approval'];
	secretPaths: readonly string[]; taskId: string; selection: ReturnType<typeof readPinnedParentSelection>;
}) {
	const guarded = pinnedClosureGit(gitCli);
	try {
		const read = createRouteGitReader(rootDir, gitCli);
		const baseTreeSha = read(['rev-parse', '--verify', `${approval.baseCommitSha}^{tree}`]).toString('ascii').trim();
		const revisions = new Map(selection.revisions.map(revision => [revision.taskId, revision]));
		const replayed = new Map<string, string>([['', baseTreeSha]]);
		const replay = (ids: readonly string[]) => {
			const key = ids.join('\0');
			const previous = replayed.get(key);
			if (previous) return previous;
			const tasks = ids.map(id => {
				const task = plan.tasks.find(entry => entry.taskId === id);
				const revision = revisions.get(id);
				if (!task || !revision) return deny('PARENT_REVISION_NOT_SELECTED', taskId);
				return { ...task, status: 'completed', parentTreeSha: revision.parentTreeSha,
					targetTreeSha: revision.targetTreeSha, patchHash: revision.patchHash };
			});
			const tree = materializeClosureTree({ baseTreeSha, tasks, rootDir, gitCli: guarded });
			replayed.set(key, tree);
			return tree;
		};
		const parent = (id: string) => replay(eligibleParentTasks(plan, id).map(entry => entry.taskId));
		for (const revision of selection.revisions) {
			const task = plan.tasks.find(entry => entry.taskId === revision.taskId);
			if (!task || parent(task.taskId) !== revision.parentTreeSha) return deny('PARENT_TREE_MISMATCH', taskId);
			assertPinnedTaskCandidate({ rootDir, gitCli, approval, secretPaths,
				task: { ...task, parentTreeSha: revision.parentTreeSha }, candidateTree: revision.targetTreeSha });
		}
		for (const record of selection.closures) {
			if (replay(record.selectedRevisions.map(entry => entry.taskId)) !== record.binding.treeSha) {
				return deny('PARENT_SLICE_TREE_MISMATCH', taskId);
			}
		}
		if (parent(taskId) !== plan.tasks.find(entry => entry.taskId === taskId)?.parentTreeSha) {
			return deny('PARENT_TREE_MISMATCH', taskId);
		}
	} catch (cause) {
		if (cause instanceof SdlcError) throw cause;
		throw new SdlcError('POLICY_VIOLATION', 'Could not replay the immutable task parent',
			{ reason: 'PARENT_TREE_UNREADABLE', taskId }, { cause });
	}
}
