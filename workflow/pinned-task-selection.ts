import { z } from 'zod';
import { materializeClosureTree, type ClosureTask } from '../execution/eligible-closure.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import type { TaskRevision } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { pinnedClosureGit } from './pinned-parent-closure.ts';
import { pinnedTaskObligations, type PinnedTaskAcceptance } from './pinned-task-acceptance.ts';
import { readPinnedTaskContext, readSelectedPinnedTaskContext } from './pinned-task-context.ts';
import { assertPinnedCommandReceipt } from './pinned-task-verification.ts';
import { qualityParentRevisionHash, qualityTaskBinding } from './quality-checkpoints.ts';
import { createRouteGitReader } from './route-base-tree.ts';
import { readSegmentVerificationInput, readSelectedSegmentVerificationInput } from './task-segment-verification-input.ts';

type Runtime = Parameters<typeof readSegmentVerificationInput>[0];
type Snapshot = Parameters<typeof readSegmentVerificationInput>[1];
type Source = ReturnType<typeof readSegmentVerificationInput>['receipt'];
type Basis = ReturnType<typeof readPinnedTaskContext>;
const digest = z.string().regex(HASH_PATTERN);
const proofs = z.object({
	commandReceiptHash: digest,
	acceptance: z.strictObject({ bindingHash: digest.nullable(), sourceHash: digest.nullable(), receiptHashes: z.array(digest) }),
});
const eventKey = (operationId: string) => `complete-pinned:${operationId}`;

/** The integration order to reconcile, once the closing task is selected and every earlier task is completed. */
export function pinnedReconciliationOrder(
	plan: { readonly tasks: readonly { readonly taskId: string; readonly status?: string }[]; readonly integrationOrder: readonly string[] },
	selectedTaskId: string,
): readonly string[] | null {
	const order = plan.integrationOrder;
	if (order.at(-1) !== selectedTaskId || new Set(order).size !== order.length || order.length !== plan.tasks.length) return null;
	if (!order.every(id => plan.tasks.some(task => task.taskId === id))) return null;
	if (!order.every(id => id === selectedTaskId || plan.tasks.find(task => task.taskId === id)?.status === 'completed')) return null;
	return order;
}

export function publishPinnedReconciliation(
	store: RuntimeStore, runId: string,
	plan: Parameters<typeof pinnedReconciliationOrder>[0], selectedTaskId: string, tree: string, now: Date, denyMessage: string,
): readonly string[] | null {
	const order = pinnedReconciliationOrder(plan, selectedTaskId);
	if (!order) return null;
	const latest = store.getLatestReconciliation(runId);
	const same = latest?.status === 'RECONCILIATION_COMPLETED' && latest.reconciledTreeSha === tree &&
		latest.integrationOrder.length === order.length && latest.integrationOrder.every((id, index) => id === order[index]);
	if (latest && !same) return deny(denyMessage);
	if (!latest) store.saveReconciliation({
		reconciliationId: `recon-${sha256({ runId, tree }).slice(0, 40)}`,
		runId, integrationOrder: [...order], reconciledTreeSha: tree, status: 'RECONCILIATION_COMPLETED',
		conflictDetails: null, reconciledAt: now.toISOString(),
	});
	return order;
}

function deny(message: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', message);
}

function completion(
	runtime: Runtime, snapshot: Snapshot, basis: Basis, source: Source,
	commandReceiptHash: string, acceptance: PinnedTaskAcceptance,
) {
	const { task, plan } = basis;
	const { runId, taskPlanHash } = snapshot;
	const { quality } = runtime.runtimeStore;
	if (!taskPlanHash || !task.verificationCommand?.length ||
		task.targetTreeSha !== null || task.patchHash !== null || task.parentTreeSha !== source.parentTreeSha) {
		return deny('Pinned task completion has no matching prepared delta');
	}
	assertPinnedCommandReceipt(runtime, runId, task.verificationCommand, source, commandReceiptHash);
	const obligations = pinnedTaskObligations(plan, task.taskId);
	const { bindingHash, sourceHash, receiptHashes } = acceptance;
	if (obligations.length) {
		if (!bindingHash || !sourceHash || !receiptHashes.length || new Set(receiptHashes).size !== receiptHashes.length) {
			return deny('Pinned task acceptance receipts are missing or incomplete');
		}
		const expectedBinding = qualityTaskBinding(snapshot, plan,
			{ ...task, targetTreeSha: source.candidate.treeSha, patchHash: source.patchHash },
			sha256({ sourceHash, verificationReceiptHash: commandReceiptHash, sourceReceiptHash: sha256(source) }));
		if (bindingHash !== sha256(expectedBinding)) return deny('Pinned acceptance receipts bind another candidate');
		const discharged = receiptHashes.flatMap(hash => {
			const receipt = quality.getReceiptByHash(runId, hash);
			if (receipt?.status !== 'passed' || sha256(receipt) !== hash || receipt.bindingHash !== bindingHash) {
				return deny('Pinned acceptance receipt is not current and passing');
			}
			return receipt.dischargedObligationIds;
		});
		if (sha256(discharged.sort()) !== sha256(obligations.map(entry => entry.obligationId).sort())) {
			return deny('Pinned acceptance did not discharge every frozen obligation');
		}
	} else if (bindingHash || sourceHash || receiptHashes.length) {
		return deny('Pinned task without acceptance obligations cannot publish acceptance receipts');
	}
	const selected: TaskRevision = {
		schemaVersion: '1.0.0', runId, taskPlanHash, taskId: task.taskId, executionRevision: 0, correctionId: null,
		parentTreeSha: source.parentTreeSha, targetTreeSha: source.candidate.treeSha, patchHash: source.patchHash,
		parentRevisionSetHash: qualityParentRevisionHash(plan, task.taskId, quality.listCurrentTaskRevisions(runId)),
		status: 'completed', receiptHashes: [...receiptHashes, commandReceiptHash],
	};
	const payload = {
		kind: 'pinned-task-selection', operationId: source.operationId, attemptId: source.attemptId, taskId: task.taskId,
		targetTreeSha: source.candidate.treeSha, patchHash: source.patchHash, commandReceiptHash, acceptance,
		segmentReceiptHash: sha256(source), retainedEditsDigest: source.retainedEditsDigest, selectedRevisionHash: sha256(selected),
	};
	return { selected, payload };
}

export function publishPinnedTaskSelection(runtime: Runtime, snapshot: Snapshot, operationId: string,
	commandReceiptHash: string, acceptance: PinnedTaskAcceptance,
) {
	const { runtimeStore: store, rootDir, gitCli } = runtime;
	const { runId } = snapshot;
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (sync !== 2 && sync !== 3) return deny('Pinned task completion requires durable publication');
	return store.transaction(() => {
		const { receipt } = readSegmentVerificationInput(runtime, snapshot, operationId);
		const basis = readPinnedTaskContext(runtime, snapshot, receipt.taskId);
		const { selected, payload } = completion(runtime, snapshot, basis, receipt, commandReceiptHash, acceptance);
		const causalId = eventKey(operationId);
		if (store.quality.listTaskRevisions(runId, selected.taskId).length ||
			store.listEvents(runId).some(event => event.causalId === causalId ||
				(event.eventType === 'TASK_COMPLETED' && event.payload.taskId === selected.taskId))) {
			return deny('Pinned task already has a completion record');
		}
		const task = { ...basis.task, status: 'completed', targetTreeSha: selected.targetTreeSha, patchHash: selected.patchHash };
		const replay = materializeClosureTree({ baseTreeSha: receipt.parentTreeSha, tasks: [task],
			rootDir, gitCli: pinnedClosureGit(gitCli) });
		if (replay !== receipt.candidate.treeSha) return deny('Pinned task delta does not replay to its candidate tree');
		const order = pinnedReconciliationOrder(basis.plan, selected.taskId);
		if (order) {
			if (!(store instanceof RuntimeStore)) return deny('Pinned reconciliation requires the runtime store');
			const tree = order.length === 1 ? replay : replayIntegrationOrder(runtime, basis.plan, selected.taskId, task);
			if (tree !== receipt.candidate.treeSha) return deny('Pinned reconciliation does not match the replayed candidate');
			publishPinnedReconciliation(store, runId, basis.plan, selected.taskId, tree, runtime.now(),
				'Pinned reconciliation does not match the replayed candidate');
		}
		store.quality.saveTaskRevision(selected);
		store.quality.selectTaskRevision(runId, selected.taskId, selected.executionRevision);
		store.updateTaskStatus(runId, selected.taskId, { status: task.status,
			parentTreeSha: selected.parentTreeSha, targetTreeSha: selected.targetTreeSha, patchHash: selected.patchHash });
		store.appendEvent(createEvent({ eventType: 'TASK_COMPLETED', runId, runtimeRevision: snapshot.runtimeRevision,
			causalId, input: payload, payload, now: runtime.now() }));
		return selected;
	});
}

export function readPinnedTaskSelection(runtime: Runtime, snapshot: Snapshot, operationId: string) {
	const { runtimeStore: store } = runtime;
	const { runId } = snapshot;
	return store.transaction(() => {
		const { receipt } = readSelectedSegmentVerificationInput(runtime, snapshot, operationId);
		const basis = readSelectedPinnedTaskContext(runtime, snapshot, receipt.taskId);
		const events = store.listEvents(runId).filter(event => event.causalId === eventKey(operationId) ||
			(event.eventType === 'TASK_COMPLETED' && event.payload.taskId === receipt.taskId));
		const [event] = events;
		const proof = proofs.safeParse(event?.payload);
		if (events.length !== 1 || !proof.success || event.eventType !== 'TASK_COMPLETED' ||
			event.causalId !== eventKey(operationId) || event.runtimeRevision !== snapshot.runtimeRevision ||
			event.inputHash !== sha256(event.payload)) return deny('Pinned task completion event is not current');
		const { selected, payload } = completion(runtime, snapshot, basis, receipt, proof.data.commandReceiptHash, proof.data.acceptance);
		if (sha256(payload) !== event.inputHash ||
			sha256(store.quality.getCurrentTaskRevision(runId, receipt.taskId)) !== sha256(selected)) {
			return deny('Pinned task selection no longer matches the verified candidate');
		}
		const order = pinnedReconciliationOrder(basis.plan, selected.taskId);
		if (order) {
			if (!(store instanceof RuntimeStore)) return deny('Pinned task selection no longer matches the verified candidate');
			const latest = store.getLatestReconciliation(runId);
			if (!latest || latest.status !== 'RECONCILIATION_COMPLETED' || latest.reconciledTreeSha !== selected.targetTreeSha ||
				latest.integrationOrder.length !== order.length || latest.integrationOrder.some((id, index) => id !== order[index])) {
				return deny('Pinned task selection no longer matches the verified candidate');
			}
		}
		return selected;
	});
}

function replayIntegrationOrder(
	runtime: Runtime,
	plan: Basis['plan'],
	selectedTaskId: string,
	selectedTask: ClosureTask,
): string {
	const baseTreeSha = createRouteGitReader(runtime.rootDir, runtime.gitCli)(
		['rev-parse', '--verify', `${plan.baseCommitSha}^{tree}`],
	).toString('ascii').trim();
	const tasks = plan.integrationOrder.map(id => {
		if (id === selectedTaskId) return selectedTask;
		const prior = plan.tasks.find(entry => entry.taskId === id);
		if (prior?.status !== 'completed' || !prior.parentTreeSha || !prior.targetTreeSha || !prior.patchHash) {
			return deny('Pinned reconciliation does not match the replayed candidate');
		}
		return prior;
	});
	return materializeClosureTree({
		baseTreeSha, tasks, rootDir: runtime.rootDir, gitCli: pinnedClosureGit(runtime.gitCli),
	});
}
