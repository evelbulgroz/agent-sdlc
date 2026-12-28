import { taskSegmentLeaseDigest, type TaskSegmentBridgeLease } from '@evelbulgroz/model-usage-govenor';
import { z } from 'zod';
import { readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { recoverTaskSegmentBridge } from './task-segment-bridge.ts';
import { taskSegmentRevisionDigest } from './task-segment-candidate-port.ts';
import { segmentOutcomeMetadata, type executePinnedTaskSegment } from './task-segment-handoff.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';

type Runtime = Parameters<typeof recoverTaskSegmentBridge>[0];
type Snapshot = Parameters<typeof recoverTaskSegmentBridge>[1];
type GovernorFactory = Parameters<typeof executePinnedTaskSegment>[2]['createGovernor'];
const digest = z.string().regex(HASH_PATTERN);
const intentSchema = z.strictObject({
	kind: z.literal('registered-task-segment'), requestHash: digest, leaseDigest: digest,
	bindingDigest: digest, stateHash: digest, briefDigest: digest, scopeDigest: digest,
});
const recoveryKey = (id: string) => `registered-segment-recovery:${id}`;

export function hasSegmentVerificationInput(runtime: Runtime, snapshot: Snapshot, operationId: string): boolean {
	return runtime.runtimeStore.listEvents(snapshot.runId)
		.some(event => event.causalId === `registered-segment-verification:${operationId}`);
}

export async function recoverPinnedTaskSegment(runtime: Runtime, snapshot: Snapshot, lease: TaskSegmentBridgeLease,
	createGovernor: GovernorFactory, signal: AbortSignal): Promise<number> {
	const { runtimeStore: store, rootDir } = runtime;
	const { runId, runtimeRevision } = snapshot;
	const { operationId, attemptId, taskId } = lease;
	const causalId = recoveryKey(operationId);
	const leaseDigest = taskSegmentLeaseDigest(lease);
	const stateHash = sha256(snapshot);
	const deny = (): never => {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned segment recovery is not proven', { reason: 'PINNED_SEGMENT_RECOVERY_REQUIRED' });
	};
	function basis() {
		signal.throwIfAborted();
		const context = readPinnedTaskContext(runtime, snapshot, taskId);
		const { ref, task, secretPaths, parentSelectionDigest } = context;
		const local = readTaskSegmentLease(rootDir, runId);
		const claim = readLatestTaskImplementationAttempt(store, runId, taskId);
		const requests = store.listEvents(runId).filter(event => event.causalId === `registered-segment:${operationId}`);
		const [event] = requests;
		const parsed = intentSchema.safeParse(event?.payload);
		if (lease.runId !== runId || !local || taskSegmentLeaseDigest(local.lease) !== leaseDigest ||
			!claim || claim.input.attemptId !== attemptId || claim.input.runtimeRevision !== runtimeRevision ||
			claim.input.inputTree !== task.parentTreeSha ||
			taskSegmentRevisionDigest(lease, { sequence: 0, treeSha: claim.input.inputTree }) !== lease.initialRevision ||
			requests.length !== 1 || event.eventType !== 'MODEL_OPERATION_REQUESTED' ||
			event.runtimeRevision !== runtimeRevision || event.inputHash !== sha256(event.payload) ||
			!parsed.success || parsed.data.leaseDigest !== leaseDigest || parsed.data.stateHash !== stateHash ||
			parsed.data.bindingDigest !== ref.digest || parsed.data.scopeDigest !== sha256({ task, secretPaths, parentSelectionDigest }) ||
			hasSegmentVerificationInput(runtime, snapshot, operationId)) return deny();
		return { local, ref, requestHash: parsed.data.requestHash };
	}
	const { ref } = basis();
	const bridge = recoverTaskSegmentBridge(runtime, snapshot);
	let active = false;
	const governor = createGovernor({
		authorizeTask: () => false,
		authorizeRecovery(candidate, id) {
			return active && id === operationId && sha256(candidate) === sha256(ref) && basis().ref.digest === ref.digest;
		},
		bridge: {
			connect: bridge.connect,
			async revokeAndDrain(candidate, closeSignal) {
				if (!active || taskSegmentLeaseDigest(candidate) !== leaseDigest) return deny();
				basis();
				return bridge.revokeAndDrain(candidate, closeSignal);
			},
		},
	});
	if (!governor.recoverImplementationOperation) return deny();
	active = true;
	try {
		const before = await governor.inspectImplementationOperation(ref, operationId);
		const routeId = readPinnedTaskContext(runtime, snapshot, taskId).approval.implementationRouteId;
		const matches = (value: typeof before) => value?.transport === 'cli-segment' && value.runId === runId &&
			value.operationId === operationId && value.taskId === taskId && value.attemptId === attemptId &&
			value.candidateRevision === lease.initialRevision && value.requestedRouteId === routeId;
		if (!matches(before)) {
			const denied = before?.status === 'denied' && before.runId === runId && before.operationId === operationId;
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned segment recovery is not proven',
				{ reason: 'PINNED_SEGMENT_RECOVERY_REQUIRED', ...(denied ? segmentOutcomeMetadata(before) : {}) });
		}
		if (before?.transport !== 'cli-segment') return deny();
		const recovered = before.closure ? before : await governor.recoverImplementationOperation(ref, operationId);
		const recorded = await governor.inspectImplementationOperation(ref, operationId);
		if (!recovered || !matches(recovered) || !recorded || sha256(recorded) !== sha256(recovered) ||
			!recovered.quiescent || !recovered.closure || !HASH_PATTERN.test(recovered.closure.processDigest)) return deny();
		const closure = recovered.closure;
		return store.transaction(() => {
			const { local, requestHash } = basis();
			if (local.status !== 'drained' || sha256(local.acknowledgement) !== sha256(closure.bridge)) return deny();
			const payload = {
				kind: 'pinned-segment-recovery', stateHash, requestHash, bindingDigest: ref.digest, leaseDigest,
				operationId, processDigest: closure.processDigest, bridgeDigest: sha256(local.acknowledgement),
				evidenceDigest: sha256(recovered), financialHoldMicrousd: recovered.financialHoldMicrousd,
			};
			const events = store.listEvents(runId).filter(event => event.causalId === causalId);
			if (events.length === 0) {
				store.appendEvent(createEvent({ runId, runtimeRevision, eventType: 'MODEL_OPERATION_COMPLETED',
					causalId, input: payload, payload, now: runtime.now() }));
			} else if (events.length !== 1 || events[0].eventType !== 'MODEL_OPERATION_COMPLETED' ||
				events[0].runtimeRevision !== runtimeRevision || events[0].inputHash !== sha256(payload) ||
				sha256(events[0].payload) !== sha256(payload)) return deny();
			return recovered.financialHoldMicrousd;
		});
	} finally { active = false; }
}
