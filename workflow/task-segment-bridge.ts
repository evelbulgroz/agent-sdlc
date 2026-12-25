import {
	taskSegmentEndpointDigest, taskSegmentLeaseDigest, type TaskSegmentBridgeLease, type TaskSegmentBridgeProvider,
} from '@evelbulgroz/model-usage-govenor';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { SdlcError } from '../policy/errors.ts';
import type { PinnedCheckRunner } from './pinned-named-check.ts';
import { drainTaskSegmentCandidatePort, prepareTaskSegmentCandidatePort } from './task-segment-candidate-port.ts';
import { openTaskSegmentMcp } from './task-segment-mcp.ts';

type Runtime = Parameters<typeof prepareTaskSegmentCandidatePort>[0];
type Snapshot = Parameters<typeof prepareTaskSegmentCandidatePort>[1];

function denied(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Task segment bridge does not have the exact live lease');
}

export function recoverTaskSegmentBridge(runtime: Runtime, snapshot: Snapshot): TaskSegmentBridgeProvider {
	return {
		async connect() { return denied(); },
		async revokeAndDrain(lease, signal) {
			signal.throwIfAborted();
			return drainTaskSegmentCandidatePort(runtime, snapshot, lease);
		},
	};
}

export async function prepareTaskSegmentBridge(runtime: Runtime, snapshot: Snapshot,
	input: Pick<TaskSegmentBridgeLease, 'taskId' | 'attemptId' | 'operationId'>,
	{ checkRunner }: { checkRunner?: PinnedCheckRunner } = {},
) {
	const endpoint = await openTaskSegmentMcp();
	try {
		const port = prepareTaskSegmentCandidatePort(runtime, snapshot, { ...input, endpointIdentity: taskSegmentEndpointDigest(endpoint.url) });
		const expected = taskSegmentLeaseDigest(port.lease);
		const recovery = recoverTaskSegmentBridge(runtime, snapshot);
		const isLive = () => {
			const record = readTaskSegmentLease(runtime.rootDir, port.lease.runId);
			return record?.status === 'open' && taskSegmentLeaseDigest(record.lease) === expected;
		};
		const provider: TaskSegmentBridgeProvider = {
			async connect(lease, maxBridgeCalls, signal) {
				if (taskSegmentLeaseDigest(lease) !== expected || !isLive()) return denied();
				return endpoint.connect(maxBridgeCalls, signal, port.invoke, isLive,
					checkRunner ? (input, callSignal) => port.runCheck(checkRunner, input, callSignal) : undefined);
			},
			async revokeAndDrain(lease, signal) {
				if (taskSegmentLeaseDigest(lease) !== expected) return denied();
				await endpoint.close();
				return recovery.revokeAndDrain(lease, signal);
			},
		};
		return { lease: port.lease, provider, close: endpoint.close };
	} catch (error) {
		await endpoint.close();
		throw error;
	}
}
