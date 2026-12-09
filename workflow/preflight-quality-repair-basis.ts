import { affectedCorrectionTasks } from '../execution/correction-rematerialization.ts';
import { eligibleParentTasks, materializeClosureTree } from '../execution/eligible-closure.ts';
import { assertPreflightRepairBaseline } from '../execution/preflight-repair-reconcile.ts';
import type { TaskRevision } from '../policy/contracts/quality-schema.ts';
import { assertTaskPlanHash, sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { getAndValidateAuthorization, getRunCheckpointQualityPolicy, type WorkflowRuntimeLike } from './node-helpers.ts';
import { qualityParentRevisionHash } from './quality-checkpoints.ts';

export function preflightQualityRepairBasis({
	runtime, snapshot, ownerTaskId,
}: {
	runtime: WorkflowRuntimeLike;
	snapshot: Readonly<RuntimeState>;
	ownerTaskId: string;
}) {
	const auth = getAndValidateAuthorization(runtime, snapshot);
	const plan = runtime.runtimeStore.getTaskPlan(snapshot.runId);
	if (!plan || plan.schemaVersion !== '2.0.0' || !plan.slices || !snapshot.taskPlanFrozen ||
		plan.baseCommitSha !== auth.baseCommitSha ||
		!snapshot.approvedSpecHash || !snapshot.taskPlanHash || !snapshot.targetTreeSha ||
		!getRunCheckpointQualityPolicy(runtime, snapshot)) {
		throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair requires a frozen quality plan and candidate');
	}
	assertTaskPlanHash(plan, snapshot.taskPlanHash);
	const quality = runtime.runtimeStore.quality;
	const selections = quality.listRevisionSelections(snapshot.runId);
	if (selections.length !== plan.tasks.length ||
		selections.some(selection => !selection.eligible || !plan.tasks.some(task => task.taskId === selection.taskId))) {
		throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair requires all current task selections');
	}
	const revisions = new Map<string, TaskRevision>();
	for (const selection of selections) {
		const revision = quality.getCurrentTaskRevision(snapshot.runId, selection.taskId);
		const task = plan.tasks.find(entry => entry.taskId === selection.taskId);
		let hasVerification = false;
		if (!revision || revision.executionRevision !== selection.executionRevision || revision.status !== 'completed' ||
			revision.runId !== snapshot.runId || revision.taskPlanHash !== snapshot.taskPlanHash ||
			!task?.verificationCommand?.length || !revision.targetTreeSha || !revision.patchHash || !revision.receiptHashes.length ||
			revision.receiptHashes.some(hash => {
				const deterministic = quality.getVerificationReceipt(snapshot.runId, hash);
				if (deterministic) {
					runtime.artifactStore.readJson(deterministic.artifactHash);
					const mismatch = deterministic.taskId !== revision.taskId ||
						deterministic.executionRevision !== revision.executionRevision ||
						deterministic.treeSha !== revision.targetTreeSha ||
						sha256(deterministic.command) !== sha256(task.verificationCommand);
					if (!mismatch) hasVerification = true;
					return mismatch;
				}
				return quality.getReceiptByHash(snapshot.runId, hash)?.status !== 'passed';
			}) || !hasVerification) {
			throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair requires completed revisions with current receipts');
		}
		revisions.set(selection.taskId, revision);
	}
	const tasks = plan.tasks.map(task => {
		const revision = revisions.get(task.taskId);
		if (!revision) throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair task revision is missing');
		return { ...task, status: 'completed' as const, parentTreeSha: revision.parentTreeSha,
			targetTreeSha: revision.targetTreeSha, patchHash: revision.patchHash };
	});
	const closurePlan = { ...plan, slices: plan.slices, tasks };
	const baseTreeSha = String(runtime.gitCli('git', ['rev-parse', `${auth.baseCommitSha}^{tree}`],
		{ cwd: runtime.rootDir, encoding: 'utf8' })).trim();
	for (const task of tasks) {
		const revision = revisions.get(task.taskId);
		if (!revision || revision.parentRevisionSetHash !== qualityParentRevisionHash(
			closurePlan, task.taskId, [...revisions.values()]) ||
			revision.parentTreeSha !== materializeClosureTree({
				baseTreeSha, tasks: eligibleParentTasks(closurePlan, task.taskId),
				rootDir: runtime.rootDir, gitCli: runtime.gitCli,
			})) {
			throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair parent revision binding changed');
		}
	}
	assertPreflightRepairBaseline({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, baseTreeSha,
		tasks, integrationOrder: plan.integrationOrder, failedTreeSha: snapshot.targetTreeSha });
	const affectedTaskIds = affectedCorrectionTasks(closurePlan, [ownerTaskId]);
	const expectedRevisions = plan.integrationOrder.map(taskId => {
		const revision = revisions.get(taskId);
		if (!revision) throw new SdlcError('POLICY_VIOLATION', 'Checkpoint repair revision disappeared');
		return { taskId, executionRevision: revision.executionRevision, patchHash: revision.patchHash };
	});
	return {
		runId: snapshot.runId, approvedSpecHash: snapshot.approvedSpecHash, taskPlanHash: snapshot.taskPlanHash,
		authorizationHash: sha256(auth), candidateTreeSha: snapshot.targetTreeSha, ownerTaskId,
		qualityPolicyHash: plan.qualityPolicyHash, budgetLedgerHash: quality.budgetHash(snapshot.runId),
		expectedRevisions, affectedTaskIds,
	};
}
