import { randomUUID } from 'node:crypto';
import { taskSegmentLeaseDigest, type TaskSegmentBridgeLease } from '@evelbulgroz/model-usage-govenor';
import { persistNewTaskSegmentLease, revokeAndDrainTaskSegment, underTaskSegmentCheck } from '../persistence/task-segment-lease.ts';
import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import type { PinnedToolRevision } from './pinned-candidate-tools.ts';
import { openPinnedCandidatePublication } from './pinned-candidate-publication.ts';
import { runPinnedNamedCheck, type PinnedCheckRunner } from './pinned-named-check.ts';

type Runtime = Parameters<typeof openPinnedCandidatePublication>[0];
type Snapshot = Parameters<typeof openPinnedCandidatePublication>[1];

export function taskSegmentRevisionDigest(lease: Pick<TaskSegmentBridgeLease, 'runId' | 'taskId' | 'attemptId'>, value: PinnedToolRevision) {
	return sha256({ runId: lease.runId, taskId: lease.taskId, attemptId: lease.attemptId, revision: value });
}

export function prepareTaskSegmentCandidatePort(
	runtime: Runtime, snapshot: Snapshot, input: Pick<TaskSegmentBridgeLease, 'taskId' | 'attemptId' | 'operationId' | 'endpointIdentity'>,
) {
	if (readPinnedTaskContext(runtime, snapshot, input.taskId).approval.implementationTransport !== 'cli-segment') {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Task segment lease requires an approved CLI route');
	}
	const port = openPinnedCandidatePublication(runtime, snapshot, input.taskId, input.attemptId);
	const initial = port.readRevision();
	if (initial.sequence !== 0) throw new SdlcError('OPERATION_NOT_PERMITTED', 'New task segment requires its initial candidate revision');
	const key = { ...input, runId: snapshot.runId };
	const lease: Readonly<TaskSegmentBridgeLease> = Object.freeze({
		...key, schemaVersion: '1.0.0', leaseId: randomUUID(), recoveryLocator: randomUUID(),
		initialRevision: taskSegmentRevisionDigest(key, initial),
	});
	persistNewTaskSegmentLease(runtime.rootDir, lease, () => {
		if (taskSegmentRevisionDigest(lease, port.readRevision()) !== lease.initialRevision) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Candidate changed before segment lease creation');
		}
	});
	return {
		lease,
		invoke(input: unknown) {
			return port.invoke(input, lease);
		},
		runCheck(runner: PinnedCheckRunner, input: unknown, signal: AbortSignal) {
			return underTaskSegmentCheck(runtime.rootDir, lease, () =>
				runPinnedNamedCheck(runtime, snapshot, lease.taskId, port.readRevision, runner, input, signal));
		},
	};
}

export function drainTaskSegmentCandidatePort(runtime: Runtime, snapshot: Snapshot, lease: TaskSegmentBridgeLease) {
	if (lease.runId !== snapshot.runId) throw new SdlcError('OPERATION_NOT_PERMITTED', 'Segment lease belongs to a different run');
	taskSegmentLeaseDigest(lease);
	return revokeAndDrainTaskSegment(runtime.rootDir, lease, () => {
		const port = openPinnedCandidatePublication(runtime, snapshot, lease.taskId, lease.attemptId, { requireExisting: true });
		const final = port.readRevision();
		return { sequence: final.sequence, revision: taskSegmentRevisionDigest(lease, final) };
	});
}
