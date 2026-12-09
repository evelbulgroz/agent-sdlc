import crypto from 'node:crypto';
import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { materializeClosureTree } from './eligible-closure.ts';
import type { DeltaTaskLike, GitCliFn, TaskDeltaResult } from './task-tree-delta.ts';

type CompletedTask = DeltaTaskLike & { readonly status: string };

function patchFor(rootDir: string, gitCli: GitCliFn, from: string, to: string): Buffer {
	return Buffer.from(gitCli('git', ['diff-tree', '-r', '-p', '--binary', from, to], {
		cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'],
	}));
}

function rawHash(patch: Buffer): string {
	return crypto.createHash('sha256').update(patch).digest('hex');
}

interface RepairBaselineInput {
	rootDir: string;
	gitCli: GitCliFn;
	baseTreeSha: string;
	tasks: readonly CompletedTask[];
	integrationOrder: readonly string[];
	failedTreeSha: string;
}

function orderedVerifiedTasks({ rootDir, gitCli, tasks, integrationOrder }: RepairBaselineInput) {
	const byId = new Map(tasks.map((task) => [task.taskId, task]));
	if (byId.size !== tasks.length || new Set(integrationOrder).size !== tasks.length ||
		integrationOrder.length !== tasks.length || integrationOrder.some((id) => !byId.has(id))) {
		throw new SdlcError('TASK_PLAN_INVALID', 'Repair reconciliation requires the complete integration order');
	}
	return integrationOrder.map((id) => {
		const task = byId.get(id);
		if (!task || task.status !== 'completed' || !task.parentTreeSha || !task.targetTreeSha || !task.patchHash) {
			throw new SdlcError('TASK_EXECUTION_FAILED', 'Repair reconciliation requires completed task deltas');
		}
		const patch = patchFor(rootDir, gitCli, task.parentTreeSha, task.targetTreeSha);
		const hash = rawHash(patch);
		if (task.patchHash !== hash && task.patchHash !== sha256(patch.toString('utf8'))) {
			throw new SdlcError('INVALID_CONTRACT', `Task delta hash mismatch for '${task.taskId}'`);
		}
		return { ...task, patchHash: hash };
	});
}

function verifyBaseline(input: RepairBaselineInput, ordered: ReturnType<typeof orderedVerifiedTasks>): void {
	const baseline = materializeClosureTree({
		baseTreeSha: input.baseTreeSha, tasks: ordered, rootDir: input.rootDir, gitCli: input.gitCli,
	});
	if (baseline !== input.failedTreeSha) {
		throw new SdlcError('RECONCILIATION_CONFLICT', 'Frozen task deltas do not recreate the failed candidate');
	}
}

export function assertPreflightRepairBaseline(input: RepairBaselineInput): void {
	verifyBaseline(input, orderedVerifiedTasks(input));
}

/**
 * Proves an owner-only revised delta recreates the repaired integration tree.
 * This does not select a revision or alter the frozen plan.
 */
export function projectPreflightRepairTaskDelta({
	rootDir, gitCli, baseTreeSha, tasks, integrationOrder, taskId, failedTreeSha, repair, editablePaths,
}: RepairBaselineInput & {
	taskId: string;
	repair: TaskDeltaResult;
	editablePaths: readonly string[];
}): { readonly targetTreeSha: string; readonly patchHash: string } {
	const baselineInput = { rootDir, gitCli, baseTreeSha, tasks, integrationOrder, failedTreeSha };
	const ordered = orderedVerifiedTasks(baselineInput);
	const owner = ordered.find((task) => task.taskId === taskId);
	if (!owner?.parentTreeSha || !owner.targetTreeSha || !editablePaths.length ||
		repair.targetTreeSha === failedTreeSha || !repair.changedFiles.length ||
		repair.changedFiles.some((file) => !editablePaths.includes(file))) {
		throw new SdlcError('PATH_CONTAINMENT_VIOLATION', 'Repair delta or owner scope is invalid');
	}
	const repairPatch = patchFor(rootDir, gitCli, failedTreeSha, repair.targetTreeSha);
	if (rawHash(repairPatch) !== repair.patchHash || !repair.patch.equals(repairPatch)) {
		throw new SdlcError('INVALID_CONTRACT', 'Repair patch does not match the captured trees');
	}
	const changed = String(gitCli('git', ['diff-tree', '-r', '--name-only', '--no-renames', '-z',
		failedTreeSha, repair.targetTreeSha], { cwd: rootDir, encoding: 'utf8' })).split('\0').filter(Boolean).sort();
	if (changed.some((file) => !editablePaths.includes(file)) ||
		JSON.stringify(changed) !== JSON.stringify([...repair.changedFiles].sort())) {
		throw new SdlcError('PATH_CONTAINMENT_VIOLATION', 'Repair patch changed an unapproved path');
	}
	verifyBaseline(baselineInput, ordered);
	const targetTreeSha = materializeClosureTree({
		baseTreeSha: owner.targetTreeSha, rootDir, gitCli,
		tasks: [{ taskId, status: 'completed', parentTreeSha: failedTreeSha,
			targetTreeSha: repair.targetTreeSha, patchHash: repair.patchHash,
			authoredPaths: editablePaths, pathPrefixes: editablePaths }],
	});
	const patchHash = rawHash(patchFor(rootDir, gitCli, owner.parentTreeSha, targetTreeSha));
	const revised = ordered.map((task) => task.taskId === taskId ? { ...task, targetTreeSha, patchHash } : task);
	const recomposed = materializeClosureTree({ baseTreeSha, tasks: revised, rootDir, gitCli });
	if (recomposed !== repair.targetTreeSha) {
		throw new SdlcError('RECONCILIATION_CONFLICT', 'Revised task deltas do not recreate the repaired candidate');
	}
	return { targetTreeSha, patchHash };
}
