import type { QualityRecords } from '../persistence/quality-records.ts';
import type { QualityPolicy } from '../policy/contracts/quality-schema.ts';

export function initializeTaskQualityBudget(
	quality: Pick<QualityRecords, 'initializeBudget'>, runId: string, qualityPolicyHash: string, policy: QualityPolicy,
) {
	return quality.initializeBudget({
		schemaVersion: '1.0.0', runId, qualityPolicyHash, revision: 0,
		counters: { executionInvocations: 0, executionDurationMs: 0, logicalDispatches: 0,
			physicalCalls: 0, inputTokens: 0, outputTokens: 0 }, reservations: [],
	}, policy);
}
