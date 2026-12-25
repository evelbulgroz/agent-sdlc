import type { VerificationDiagnosticStore } from '../policy/reliability.ts';
import type { GovernorLike, MinimalExecutorInput } from './minimal-executor-types.ts';

export async function assessRouteAttempt(
	destination: { recordDiagnostic?: VerificationDiagnosticStore['recordDiagnostic'] } | null,
	request: {
		runId: string; operationId: string;
		attribution: { taskId: string; nodeAttempt: number; phase: string; nodeId: string };
	},
	governor: GovernorLike,
	engineAttemptId: string,
	entry: MinimalExecutorInput['routeEntry'],
	beforeDispatch: () => void,
) {
	const { runId, operationId, attribution } = request;
	const record = !governor.synthetic && destination?.recordDiagnostic?.bind(destination);
	if (record) record({
		runId, diagnosticId: `route-operation:${operationId}`, taskId: attribution.taskId,
		kind: 'route.operation', now: new Date(),
		payload: {
			schemaVersion: '1.0.0', operationId, taskId: attribution.taskId,
			engineAttempt: attribution.nodeAttempt, engineAttemptId, phase: attribution.phase, entry: entry ?? attribution.nodeId,
		},
	});
	let failureReason: 'assessment-failed' | 'attempt-not-admitted' = 'assessment-failed';
	try {
		if (typeof governor.assertCanReserve === 'function') await governor.assertCanReserve(request);
		failureReason = 'attempt-not-admitted';
		beforeDispatch();
	} catch (error) {
		if (record) record({
			runId, diagnosticId: `route-nondispatch:${operationId}`, taskId: attribution.taskId,
			kind: 'route.nondispatch', now: new Date(),
			payload: { schemaVersion: '1.0.0', operationId, reason: failureReason },
		});
		throw error;
	}
}
