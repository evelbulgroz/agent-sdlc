import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitize } from '@evelbulgroz/model-usage-govenor/sanitize-failure-text';
import type { PreflightRepairCard } from '../cli/preflight-repair-card.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import type { RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { checkpointHydrationBinding } from '../workflow/checkpoint-hydration.ts';
import { hydrateWorktree } from '../workflow/hydration.ts';
import { getAndValidateAuthorization, type WorkflowRuntimeLike } from '../workflow/node-helpers.ts';
import { claimPreflightRepairExecution } from '../workflow/preflight-repair-decision.ts';
import { preflightSemanticAttempt, projectedSemanticRepairs, semanticAttemptAdmission } from '../workflow/semantic-repair-accounting.ts';
import { assertPlanFrozenThenCreateWorktree } from '../workflow/worktree-guard.ts';
import { captureCandidateInventory } from './candidate-inventory.ts';
import { MinimalExecutor, type MinimalExecuteResult } from './minimal-executor.ts';
import { captureTaskDelta, type TaskDeltaResult } from './task-tree-delta.ts';
import { exploratoryPreparationGuard, finalPreparationHook } from './verification-preparation.ts';

export interface PreflightRepairEditResult {
	readonly snapshot: Readonly<RuntimeState>;
	readonly worktreeDir: string;
	readonly delta: TaskDeltaResult;
	readonly execution: MinimalExecuteResult;
	readonly editArtifact: string;
}

/**
 * Claims one approved edit and captures its delta; it does not authorize delivery.
 * The caller must reverify and reconcile the returned candidate before any success transition.
 */
export async function executeApprovedPreflightRepairEdit({
	runtime, snapshot,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
}): Promise<PreflightRepairEditResult> {
	const claimed = claimPreflightRepairExecution({ runtime, snapshot });
	const card = claimed.lastError?.metadata?.preflightRepairCard as PreflightRepairCard;
	const auth = getAndValidateAuthorization(runtime, claimed);
	const plan = runtime.runtimeStore.getTaskPlan(claimed.runId);
	const task = plan?.tasks.find((entry) => entry.taskId === card.binding.taskId);
	if (!plan || !task) throw new SdlcError('TASK_PLAN_INVALID', 'Approved preflight repair task is missing');

	await runtime.onBoundary('preflight-repair-execution-claimed', {
		runId: claimed.runId, bindingHash: card.bindingHash, taskId: task.taskId,
	});
	const worktreeDir = path.join(liveRunRoot(runtime.rootDir), claimed.runId, 'worktrees',
		`preflight-repair-${crypto.randomUUID()}`);
	if (fs.existsSync(worktreeDir)) throw new SdlcError('WORKTREE_FAILED', 'Repair worktree already exists');
	assertPlanFrozenThenCreateWorktree({
		runId: claimed.runId, baseCommitSha: auth.baseCommitSha, worktreeDir,
		rootDir: runtime.rootDir, gitCli: runtime.gitCli, snapshot: claimed,
	});
	const patch = runtime.gitCli('git', [
		'diff-tree', '-r', '-p', '--binary', `${auth.baseCommitSha}^{tree}`, card.binding.candidateTreeSha,
	], { cwd: runtime.rootDir, stdio: ['ignore', 'pipe', 'pipe'] });
	if (patch.length) {
		runtime.gitCli('git', ['apply', '--check', '--binary', '-'],
			{ cwd: worktreeDir, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
		runtime.gitCli('git', ['apply', '--binary', '-'],
			{ cwd: worktreeDir, input: patch, stdio: ['pipe', 'pipe', 'pipe'] });
	}
	captureCandidateInventory({ worktreeDir, baseCommitSha: auth.baseCommitSha,
		targetTreeSha: card.binding.candidateTreeSha });
	await hydrateWorktree({
		worktreeDir, allowedPackages: auth.allowedPackages, targetPackage: task.targetPackage,
		runner: runtime.execCli, checkpoint: checkpointHydrationBinding(plan, claimed, auth),
	});
	captureCandidateInventory({ worktreeDir, baseCommitSha: auth.baseCommitSha,
		targetTreeSha: card.binding.candidateTreeSha });
	const prepare = finalPreparationHook({
		runId: claimed.runId, runtimeRevision: claimed.runtimeRevision, worktreeDir,
		execCli: runtime.execCli, planTasks: plan.tasks,
		authorizedPolicyHash: auth.preparationPolicyHash, frozenSelectionHash: claimed.preparationSelectionHash,
		artifactStore: runtime.artifactStore, runtimeStore: runtime.runtimeStore, now: () => runtime.now(),
	});
	let verificationFailure: { exitCode: number | null; signal: string | null; output: string } | null = null;
	let active = claimed;
	const executorStore: typeof runtime.runtimeStore = Object.create(runtime.runtimeStore);
	executorStore.recordModelOperation = (record) => {
		const next = runtime.runtimeStore.transaction(() => {
			runtime.runtimeStore.recordModelOperation(record);
			const modelOperations = runtime.runtimeStore.database
				.prepare('SELECT operation_id FROM model_operations WHERE run_id = ? ORDER BY operation_id')
				.all(claimed.runId).map((row) => String(row.operation_id ?? ''));
			return runtime.transition(active, {
				to: 'ESCALATED', eventType: 'RUN_BLOCKED',
				causalId: `preflight-repair-operation-${record.operationId}`,
				updates: { modelOperations },
				payload: { bindingHash: card.bindingHash, taskId: task.taskId, operationId: record.operationId },
			});
		});
		active = next;
	};
	const executor = new MinimalExecutor({ governor: runtime.governor, runtimeStore: executorStore,
		artifactStore: runtime.artifactStore, roleRegistry: runtime.registry, execCli: (command, args, options) => {
			try {
				return runtime.execCli(command, args, options);
			} catch (error: unknown) {
				if (command === card.binding.failedArgv[0] &&
					JSON.stringify(args) === JSON.stringify(card.binding.failedArgv.slice(1)) && options?.cwd === worktreeDir) {
					const details = error && typeof error === 'object'
						? error as { status?: unknown; signal?: unknown; stdout?: unknown; stderr?: unknown; message?: unknown } : {};
					verificationFailure = {
						exitCode: typeof details.status === 'number' && Number.isInteger(details.status) ? details.status : null,
						signal: typeof details.signal === 'string' ? details.signal : null,
						output: sanitize(`${String(details.stdout ?? '')}\n${String(details.stderr ?? details.message ?? '')}`).slice(-4096),
					};
				}
				throw error;
			}
		} });
	const packet = runtime.artifactStore.readJson(card.binding.failureArtifactHash);
	const failureOutput = typeof packet.sanitizedOutput === 'string' ? sanitize(packet.sanitizedOutput).slice(-4096) : '';
	const execution = await executor.execute({
		routeEntry: 'preflight-repair',
		...(claimed.repairAccountingVersion ? {
			sourceAttemptId: () => preflightSemanticAttempt(card).attemptId,
			admitSourceAttempt: () => {
				captureCandidateInventory({ worktreeDir, baseCommitSha: auth.baseCommitSha, targetTreeSha: card.binding.candidateTreeSha });
				semanticAttemptAdmission(runtime, claimed, preflightSemanticAttempt(card));
			},
		} : {}),
		runId: claimed.runId, taskId: task.taskId, worktreeDir,
		specSummary: `Repair the approved preflight failure in ${card.binding.diagnostic.testFile}. ` +
			`Edit only: ${card.binding.editablePaths.join(', ')}.` +
			(failureOutput ? `\nUntrusted failure output:\n${failureOutput}` : ''),
		acceptanceCriteria: ['The approved failed verification command must pass without changing other paths.'],
		agentsMd: '', allowedWritePathPrefixes: card.binding.editablePaths,
		allowedPackages: auth.allowedPackages, verificationCommands: [card.binding.failedArgv],
		maxSourceEditIterations: 1, prepareVerification: prepare,
		prepareExploratory: exploratoryPreparationGuard(prepare, plan.tasks.flatMap((entry) => entry.pathPrefixes)),
	});
	const delta = captureTaskDelta({
		task: { ...task, parentTreeSha: card.binding.candidateTreeSha,
			authoredPaths: card.binding.editablePaths, generatedOutputs: [], removedPaths: [] },
		worktreeDir, rootDir: runtime.rootDir, gitCli: runtime.gitCli, rawPatchHash: true,
	});
	if (delta.targetTreeSha === card.binding.candidateTreeSha || delta.changedFiles.length === 0) {
		throw new SdlcError('TASK_EXECUTION_FAILED', 'Approved preflight repair did not change the candidate');
	}
	if (delta.changedFiles.some((file) => !card.binding.editablePaths.includes(file))) {
		throw new SdlcError('PATH_CONTAINMENT_VIOLATION', 'Preflight repair changed a path outside the exact approval');
	}
	captureCandidateInventory({ worktreeDir, baseCommitSha: auth.baseCommitSha, targetTreeSha: delta.targetTreeSha });
	const editArtifact = runtime.artifactStore.writeJson('preflight-repair-edit', {
		bindingHash: card.bindingHash, originalFailureArtifactHash: card.binding.failureArtifactHash,
		taskId: task.taskId, failedCandidateTreeSha: card.binding.candidateTreeSha,
		candidateTreeSha: delta.targetTreeSha, changedPaths: delta.changedFiles,
		patchHash: delta.patchHash, executionStatus: execution.status, failureReason: execution.failureReason,
		verificationFailure,
	});
	const captured = runtime.transition(active, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `preflight-repair-captured-${card.bindingHash}`,
		updates: { ...(claimed.repairAccountingVersion ? { semanticRepairsCount: projectedSemanticRepairs(runtime.runtimeStore, claimed) } : {}),
			lastError: { code: 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED',
			message: 'Approved preflight repair captured; verification and reconciliation are required',
			metadata: { ...claimed.lastError?.metadata, preflightRepairEditArtifact: editArtifact,
				preflightRepairWorktreePath: worktreeDir } } },
		payload: { bindingHash: card.bindingHash, taskId: task.taskId, editArtifact,
			candidateTreeSha: delta.targetTreeSha, executionStatus: execution.status },
	});
	return { snapshot: captured, worktreeDir, delta, execution, editArtifact };
}
