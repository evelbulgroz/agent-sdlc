import { createHash } from 'node:crypto';

const hash = 'a'.repeat(64);
const digest = value => createHash('sha256')
	.update(JSON.stringify(value, Object.keys(value).sort())).digest('hex');

export function buildAttempt({ id, attId, resId, opId, profile, prompt, completion, cost, usageSource, tokenDetails }) {
	const charge = {
		promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion,
		physicalCalls: 1, costMicrousd: cost, premiumRequestUnits: 1,
	};
	return {
		id, usageRecordId: `usage-${attId}`, reservationId: resId, attemptId: attId, operationId: opId,
		routeId: 'openai-gpt-5', provider: 'openai', model: 'gpt-5', canonicalVendor: 'openai',
		routeClass: 'standard', consumer: 'agent-sdlc', profile, retryIndex: 0, failoverIndex: 0,
		startedAt: '2026-11-02T00:00:00.000Z', completedAt: '2026-11-02T00:00:01.000Z', durationMs: 100,
		outcome: 'succeeded', reservationCharge: charge, estimator: { name: 'char-div-4', version: '1.0.0' },
		executionProvenFalse: false, charge, usageSource, pricingVersion: '1.0.0',
		runLimitSnapshot: { maxTotalTokens: 100000, maxPhysicalCalls: 50, maxCostMicrousd: 500000, maxPremiumRequestUnits: 50 },
		remainingRunBudget: { totalTokens: 99000, physicalCalls: 47, costMicrousd: 498500, premiumRequestUnits: 47 },
		...(tokenDetails ? { tokenDetails } : {}),
	};
}

export function withSegmentFixture(ledger, segments) {
	const { runId } = ledger;
	const admittedAtMs = Date.parse(ledger.createdAt);
	const deadlineAtMs = Date.parse(ledger.runDeadlineAt);
	const binding = {
		schemaVersion: '1.0.0', runId, consumer: 'agent-sdlc', profile: 'codex', criticProfiles: ['critic-review'],
		routeId: 'codex', transport: 'cli-segment', approvalDigest: hash, baseCommitSha: hash.slice(0, 40),
		planDigest: hash, policyDigest: hash, runtimeDigest: hash, dataScopeDigest: hash,
		credentialMode: 'dedicated-api-key', deadlineAtMs, costCeilingMicrousd: 1000,
	};
	const records = Object.fromEntries(Object.entries(segments).map(([operationId, { usage, closed, dispatched, hold }]) => {
		const lease = {
			schemaVersion: '1.0.0', runId, taskId: 'task', operationId, attemptId: operationId,
			leaseId: operationId, initialRevision: hash, endpointIdentity: hash, recoveryLocator: operationId,
		};
		return [operationId, {
			operationId, inputDigest: hash, lease, reservationMicrousd: 100, admittedAtMs,
			deadlineAtMs, recoveryRequested: false, usage,
			...(dispatched ? { dispatchedAtMs: admittedAtMs + 1 } : {}),
			...(hold ? { reason: 'held' } : {}),
			...(closed ? {
				endedAtMs: admittedAtMs + 2,
				closure: {
					processDigest: hash,
					bridge: { schemaVersion: '1.0.0', leaseDigest: digest(lease), finalRevision: hash, fenceSequence: 1, disposition: 'drained' },
				},
			} : {}),
		}];
	}));
	return {
		...ledger,
		schemaVersion: '1.3.0',
		implementation: { binding, digest: digest(binding), segments: records, denials: {}, overrun: false },
	};
}
