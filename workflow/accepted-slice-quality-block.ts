// Opens a quality-review card when an accepted slice fails canonical preflight as a quality failure.

import type { RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { buildIntegrationFailure } from '../cli/status-integration-failure.ts';
import type { PreflightFailResult } from '../review/verifier.ts';
import { type WorkflowRuntimeLike, resolveCheckpointQualityContext } from './node-helpers.ts';
import { blockQualityCheckpoint } from './quality-interrupt.ts';

export async function blockAcceptedSliceQualityFailure(
	runtime: WorkflowRuntimeLike,
	snapshot: Readonly<RuntimeState>,
	result: PreflightFailResult,
): Promise<{ snapshot: Readonly<RuntimeState> } | null> {
	if (result.failurePacket?.classification !== 'quality_failure' || snapshot.qualityCheckpointKind !== 'slice') return null;
	let context;
	try {
		context = resolveCheckpointQualityContext(runtime, snapshot, { allowAccepted: true });
	} catch (error: unknown) {
		if (error instanceof SdlcError && error.code === 'POLICY_VIOLATION') return null;
		throw error;
	}
	if (context?.closure.status !== 'accepted') return null;
	return {
		snapshot: await blockQualityCheckpoint({
			runtime,
			snapshot,
			context,
			status: 'PREFLIGHT_FAILED',
			reason: 'Canonical final preflight failed for the bound quality candidate',
			findings: [result.failurePacket],
			candidateVerification: result.candidateVerification,
			integrationFailure: buildIntegrationFailure({
				haltPath: 'QUALITY_CHECKPOINT_PREFLIGHT',
				failurePacket: result.failurePacket,
				diagnostics: result.integrationDiagnostics ?? null,
			}),
		}),
	};
}
