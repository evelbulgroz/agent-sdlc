import type { LedgerEnvelope } from '@evelbulgroz/model-usage-govenor/ledger';

type Implementation = NonNullable<LedgerEnvelope['implementation']>;

export function summarizeGovernorSegments(implementation: Implementation) {
	const totals = {
		admitted: 0,
		dispatched: 0,
		open: 0,
		provenNotExecuted: 0,
		usage: { complete: 0, partial: 0, missing: 0 },
		inputTokens: null as number | null,
		outputTokens: null as number | null,
		physicalCalls: null,
		confirmedBillingMicrousd: null,
		settledEstimateMicrousd: 0,
		activeExposureMicrousd: 0,
		financialHoldMicrousd: 0,
	};
	for (const segment of Object.values(implementation.segments)) {
		const { usage, closure } = segment;
		totals.admitted++;
		if (segment.dispatchedAtMs !== undefined) totals.dispatched++;
		if (!closure) totals.open++;
		if (usage.kind === 'proven-no-execution') {
			totals.provenNotExecuted++;
			continue;
		}
		totals.usage[usage.kind]++;
		const estimate = 'estimateMicrousd' in usage ? usage.estimateMicrousd : undefined;
		if ('inputTokens' in usage) {
			totals.inputTokens = (totals.inputTokens ?? 0) + usage.inputTokens;
			totals.outputTokens = (totals.outputTokens ?? 0) + usage.outputTokens;
		}
		const exposure = Math.max(estimate ?? 0, segment.reservationMicrousd);
		if (usage.kind === 'complete' && closure) totals.settledEstimateMicrousd += usage.estimateMicrousd;
		else if (closure || segment.reason === 'held' || segment.recoveryRequested) totals.financialHoldMicrousd += exposure;
		else totals.activeExposureMicrousd += exposure;
	}
	return totals;
}
