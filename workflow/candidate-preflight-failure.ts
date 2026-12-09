import type { RuntimeState } from '../policy/contracts.ts';
import type { PreflightFailResult } from '../review/verifier.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';

export async function blockCandidatePreflight(
	runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, result: PreflightFailResult,
): Promise<{ snapshot: Readonly<RuntimeState> }> {
	const candidateVerification = result.candidateVerification;
	if (!candidateVerification) throw new Error('Candidate verification diagnostic is required');
	const next = runtime.transition(snapshot, {
		to: 'ESCALATED', eventType: 'RUN_BLOCKED', causalId: `candidate-preflight-${snapshot.runtimeRevision}`,
		updates: { blockedReason: 'PREFLIGHT_FAILED', lastError: {
			code: 'PREFLIGHT_FAILED', message: `Candidate verification failed: ${candidateVerification.reason}`,
			metadata: { candidateVerification, failurePacketArtifact: result.outputArtifact },
		} },
		payload: { reason: 'PREFLIGHT_FAILED', candidateVerification, failurePacket: result.failurePacket,
			failurePacketArtifact: result.outputArtifact },
	});
	await runtime.onBoundary('candidate-preflight-failure-recorded', { runId: next.runId, runtimeRevision: next.runtimeRevision });
	return { snapshot: next };
}
