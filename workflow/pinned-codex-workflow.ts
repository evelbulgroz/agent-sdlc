import { claimImplementationAttempt, readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { CriticGovernorLike } from '../review/critic-review.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { preparePinnedSliceClosure } from './pinned-slice-closure.ts';
import { enterPinnedSliceQa } from './pinned-slice-qa.ts';
import { assertPinnedEvidenceAdapters, collectPinnedTaskAcceptance, pinnedTaskObligations, type PinnedAcceptanceRunner } from './pinned-task-acceptance.ts';
import type { PinnedGovernedQaPort } from './pinned-qa-governor.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import { publishPinnedTaskSelection, readPinnedTaskSelection } from './pinned-task-selection.ts';
import type { PinnedHostCommandPort } from '../execution/host-command-environment.ts';
import { runPinnedHostBasePreflight } from './pinned-host-preflight.ts';
import { PINNED_CHECK_FAILURE_REASONS, PINNED_HOST_PREFLIGHT_FAILURE_REASONS, runPinnedBaseCheck, verifyPinnedTaskCommand, type PinnedVerificationRunner } from './pinned-task-verification.ts';
import { createRouteGitReader } from './route-base-tree.ts';
import { executePinnedTaskSegment } from './task-segment-handoff.ts';
import { hasSegmentVerificationInput, recoverPinnedTaskSegment } from './task-segment-recovery.ts';

type SegmentOptions = Parameters<typeof executePinnedTaskSegment>[2];
export interface PinnedCodexQualificationPort {
	readonly createGovernor: SegmentOptions['createGovernor'];
	readonly checkRunner: SegmentOptions['checkRunner'];
	readonly verificationRunner: PinnedVerificationRunner;
	readonly acceptanceRunner?: PinnedAcceptanceRunner;
	readonly assertAcceptanceRegistration?: (registration: Parameters<PinnedAcceptanceRunner>[0]['registration']) => void;
	readonly qaGovernor?: CriticGovernorLike & { readonly synthetic: true };
	readonly governedQa?: PinnedGovernedQaPort;
	readonly preflightRunner?: PinnedVerificationRunner;
	readonly hostCommand?: PinnedHostCommandPort;
	readonly signal: AbortSignal;
}

function stop(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned Codex candidate qualification cannot proceed', { reason });
}

function configured(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || !port || typeof port.createGovernor !== 'function' ||
		typeof port.checkRunner !== 'function' || typeof port.verificationRunner !== 'function' || !port.signal ||
		(port.acceptanceRunner !== undefined && typeof port.acceptanceRunner !== 'function') ||
		(port.qaGovernor !== undefined && (port.qaGovernor.synthetic !== true || typeof port.qaGovernor.execute !== 'function')) ||
		(port.governedQa !== undefined && (port.qaGovernor || typeof port.governedQa.execute !== 'function' ||
			typeof port.governedQa.readLedger !== 'function')) ||
		snapshot.worktreePath || snapshot.integrationWorktreePath || store.getGitCommit(snapshot.runId)) {
		return stop('PINNED_CANDIDATE_WORKSPACE_UNAVAILABLE');
	}
	port.signal.throwIfAborted();
	if (sha256(store.getRun(snapshot.runId)) !== sha256(snapshot)) return stop('PINNED_RUNTIME_CHANGED');
	const registration = readRegisteredImplementationBinding(store, snapshot, runtime.now());
	const approval = getSelectedApproval(runtime, snapshot);
	if (registration.binding.transport !== 'cli-segment' || !approval.allowedOperations.runAllowlistedCommands) {
		return stop('PINNED_CODEX_ROUTE_REQUIRED');
	}
	const { binding, plan, ref } = registration;
	const taskId = plan.integrationOrder[0];
	const task = plan.tasks.find(entry => entry.taskId === taskId);
	const slice = plan.slices.find(entry => entry.sliceId === task?.sliceId);
	if (!task?.implementation || !slice || task.dependsOn.length || slice.dependsOn.length ||
		plan.tasks.some(entry => entry.taskId !== taskId && entry.status !== 'pending')) {
		return stop('PINNED_FIRST_TASK_REQUIRED');
	}
	if (port.acceptanceRunner) pinnedTaskObligations(plan, taskId);
	const inputTree = createRouteGitReader(runtime.rootDir, runtime.gitCli)(
		['rev-parse', '--verify', `${binding.baseCommitSha}^{tree}`],
	).toString('ascii').trim();
	if (!GIT_SHA.test(inputTree)) return stop('PINNED_BASE_TREE_UNAVAILABLE');
	const workspace = { bindingDigest: ref.digest, taskId, inputTree };
	const { rootDir, gitCli, now, artifactStore, frozenRouteWorkspace } = runtime;
	return { port, runtime: { rootDir, gitCli, now, artifactStore, frozenRouteWorkspace, runtimeStore: store }, store, task, workspace };
}

function requireWorkspaceBoundary(
	store: RuntimeStore, snapshot: Readonly<RuntimeState>, workspace: ReturnType<typeof configured>['workspace'],
	type: 'PINNED_WORKSPACE_PREPARED' | 'PINNED_WORKSPACE_READY',
) {
	const events = store.listEvents(snapshot.runId).filter(event => event.eventType === type);
	const [event] = events;
	if (events.length !== 1 || event.runtimeRevision !== snapshot.runtimeRevision ||
		event.stateHash !== sha256(snapshot) || event.outputHash !== sha256(workspace) ||
		sha256(event.payload) !== event.outputHash) return stop('PINNED_WORKSPACE_BINDING_UNAVAILABLE');
}

export function preparePinnedCodexWorkspace(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, bindingDigest: string) {
	const { task, workspace } = configured(runtime, snapshot);
	if (snapshot.state !== 'PREPARING_WORKSPACE' || workspace.bindingDigest !== bindingDigest || task.status !== 'pending') {
		return stop('PINNED_FIRST_TASK_REQUIRED');
	}
	return runtime.transition(snapshot, {
		to: 'HYDRATING_WORKSPACE', eventType: 'PINNED_WORKSPACE_PREPARED',
		causalId: `pinned-prepare-${snapshot.runtimeRevision}`, updates: {}, payload: workspace,
	});
}

export function readyPinnedCodexWorkspace(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const { store, task, workspace } = configured(runtime, snapshot);
	requireWorkspaceBoundary(store, snapshot, workspace, 'PINNED_WORKSPACE_PREPARED');
	if (snapshot.state !== 'HYDRATING_WORKSPACE' || task.status !== 'pending') return stop('PINNED_FIRST_TASK_REQUIRED');
	return runtime.transition(snapshot, {
		to: 'EXECUTING_IMPLEMENTATION', eventType: 'PINNED_WORKSPACE_READY',
		causalId: `pinned-ready-${snapshot.runtimeRevision}`, updates: { activeGeneration: 0 }, payload: workspace,
	});
}

function failedPinnedCheck(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, taskId: string, error: unknown) {
	const reason = error instanceof SdlcError ? error.metadata.reason : undefined;
	if (!(error instanceof SdlcError) || error.code !== 'TASK_EXECUTION_FAILED' || typeof reason !== 'string' ||
		(!PINNED_CHECK_FAILURE_REASONS.has(reason) && !PINNED_HOST_PREFLIGHT_FAILURE_REASONS.has(reason))) throw error;
	return runtime.transition(snapshot, {
		to: 'FAILED', eventType: 'RUN_FAILED', causalId: `pinned_check_failed-${snapshot.runtimeRevision}`,
		updates: { activeModelOperationId: null, lastError: { code: error.code, message: error.message, metadata: { ...error.metadata, taskId } } },
		payload: { error: error.message, reason: error.metadata.reason },
	});
}

async function guardDeniedSegment<T>(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, taskId: string, run: () => Promise<T>) {
	try { return await run(); } catch (error) {
		if (!(error instanceof SdlcError) || error.code !== 'OPERATION_NOT_PERMITTED' || error.metadata.segmentStatus !== 'denied') throw error;
		const { segmentStatus, segmentReason, segmentTerminal } = error.metadata;
		return runtime.transition(snapshot, {
			to: 'FAILED', eventType: 'RUN_FAILED', causalId: `pinned_segment_denied-${snapshot.runtimeRevision}`,
			updates: { activeModelOperationId: null, lastError: { code: error.code, message: error.message,
				metadata: { reason: 'PINNED_SEGMENT_DENIED', segmentStatus, segmentReason, segmentTerminal, taskId } } },
			payload: { error: error.message, reason: 'PINNED_SEGMENT_DENIED' },
		});
	}
}

export async function executePinnedCodexQualification(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const { store, port, runtime: pinned, workspace, task: currentTask } = configured(runtime, snapshot);
	requireWorkspaceBoundary(store, snapshot, workspace, 'PINNED_WORKSPACE_READY');
	if (snapshot.state !== 'EXECUTING_IMPLEMENTATION') return stop('PINNED_EXECUTION_STATE_REQUIRED');
	const { runId, runtimeRevision } = snapshot;
	const { taskId, inputTree } = workspace;
	const identity = sha256({ runId, runtimeRevision, workspace }).slice(0, 40);
	const attemptId = `pinned-${identity}`;
	const operationId = `codex:${identity}`;
	const record = (causalId: string, payload: Record<string, unknown>) => {
		const events = store.listEvents(runId).filter(event => event.causalId === causalId);
		if (!events.length) {
			store.appendEvent(createEvent({ eventType: 'VERIFICATION_PASSED', runId, runtimeRevision,
				causalId, input: payload, payload, now: runtime.now() }));
		} else if (events.length !== 1 || events[0].eventType !== 'VERIFICATION_PASSED' ||
			events[0].runtimeRevision !== runtimeRevision || events[0].inputHash !== sha256(payload) ||
			sha256(events[0].payload) !== events[0].inputHash) return stop('PINNED_VERIFICATION_EVENT_INCONSISTENT');
	};
	const markVerified = (receiptHash: string) => {
		record(`pinned-verified:${operationId}`, { kind: 'pinned-task-command', operationId, taskId, receiptHash, stateHash: sha256(snapshot) });
	};
	const finishSelection = async () => {
		const selected = readPinnedTaskSelection(pinned, snapshot, operationId);
		if (!port.acceptanceRunner) return snapshot;
		const closure = await preparePinnedSliceClosure(runtime, snapshot, operationId, port.acceptanceRunner, port.signal);
		return store.transaction(() => {
			if (sha256(readPinnedTaskSelection(pinned, snapshot, operationId)) !== sha256(selected)) return stop('PINNED_TASK_SELECTION_CHANGED');
			if (closure?.binding.checkpointKind === 'slice' && (port.qaGovernor || port.governedQa)) {
				return enterPinnedSliceQa(runtime, snapshot, closure, selected);
			}
			const [verification] = selected.receiptHashes.filter(hash => store.quality.getVerificationReceipt(runId, hash));
			if (!verification) return stop('PINNED_VERIFICATION_EVENT_INCONSISTENT');
			markVerified(verification);
			return snapshot;
		});
	};
	if (currentTask.status === 'completed') {
		return finishSelection();
	}
	const attemptInput = { runId, taskId, inputTree, attemptId, phase: 'task' as const, runtimeRevision };
	const existingLease = readTaskSegmentLease(runtime.rootDir, runId);
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return stop('PINNED_DURABLE_ADMISSION_REQUIRED');
	store.transaction(() => {
		const { task } = configured(runtime, snapshot);
		const previous = readLatestTaskImplementationAttempt(store, runId, taskId);
		if (previous && (previous.debited || sha256(previous.input) !== sha256(attemptInput))) {
			return stop('PINNED_FIRST_ATTEMPT_REQUIRED');
		}
		if (task.status === 'pending' && !previous && !existingLease) {
			store.updateTaskStatus(runId, taskId, { status: 'in_progress', parentTreeSha: inputTree });
		} else if (task.status !== 'in_progress' || task.parentTreeSha !== inputTree || !previous) {
			return stop('PINNED_FIRST_ATTEMPT_REQUIRED');
		}
		const { plan } = readPinnedTaskContext(pinned, snapshot, taskId);
		if (!existingLease && port.assertAcceptanceRegistration) {
			const sliceId = task.sliceId;
			const closesSlice = plan.tasks.filter(entry => entry.sliceId === sliceId).length === 1;
			assertPinnedEvidenceAdapters(plan, plan.evidenceObligations.filter(({ owner }) =>
				(owner.kind === 'task' && owner.id === taskId) ||
				(closesSlice && owner.kind === 'slice' && owner.id === sliceId)), port.assertAcceptanceRegistration);
		}
		if (claimImplementationAttempt(store, attemptInput, runtime.now()).debited) return stop('PINNED_FIRST_ATTEMPT_REQUIRED');
	});
	if (existingLease) {
		if (existingLease.lease.operationId !== operationId ||
			existingLease.lease.attemptId !== attemptId || existingLease.lease.taskId !== taskId) {
			return stop('PINNED_SEGMENT_RECOVERY_REQUIRED');
		}
		if (!hasSegmentVerificationInput(pinned, snapshot, operationId)) {
			const recovered = await guardDeniedSegment(runtime, snapshot, taskId, () =>
				recoverPinnedTaskSegment(pinned, snapshot, existingLease.lease, port.createGovernor, port.signal));
			if (typeof recovered !== 'number') return recovered;
			const financialHoldMicrousd = recovered;
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Interrupted Codex segment closed without candidate promotion', {
				reason: 'PINNED_SEGMENT_RECOVERED', operationId, financialHoldMicrousd,
			});
		}
	} else {
		try {
			await runPinnedBaseCheck(pinned, snapshot, taskId, inputTree, port.verificationRunner, port.signal);
			if (await runPinnedHostBasePreflight(runtime, snapshot) === 'stop') return snapshot;
		} catch (error) {
			return failedPinnedCheck(runtime, snapshot, taskId, error);
		}
		const executed = await guardDeniedSegment(runtime, snapshot, taskId, () => executePinnedTaskSegment(pinned, snapshot, {
			taskId, attemptId, operationId, checkRunner: port.checkRunner, createGovernor: port.createGovernor, signal: port.signal,
		}));
		if ('state' in executed) return executed;
	}
	let receiptHash: string;
	try {
		({ receiptHash } = await verifyPinnedTaskCommand(pinned, snapshot, operationId, port.verificationRunner, port.signal));
	} catch (error) {
		return failedPinnedCheck(runtime, snapshot, taskId, error);
	}
	const acceptance = port.acceptanceRunner
		? await collectPinnedTaskAcceptance(runtime, snapshot, operationId, receiptHash, port.acceptanceRunner, port.signal)
		: null;
	store.transaction(() => {
		configured(runtime, snapshot);
		if (acceptance) {
			record(`pinned-acceptance:${operationId}`, { kind: 'pinned-task-acceptance', operationId, taskId, receiptHash,
				stateHash: sha256(snapshot), ...acceptance });
			publishPinnedTaskSelection(pinned, snapshot, operationId, receiptHash, acceptance);
		} else markVerified(receiptHash);
	});
	return acceptance ? finishSelection() : snapshot;
}
