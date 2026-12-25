import type { LedgerEnvelope } from '@evelbulgroz/model-usage-govenor/ledger';
import { z } from 'zod';
import type { RuntimeEvidence } from '../reliability/run-evidence.ts';

type RuntimeOperation = RuntimeEvidence['operations'][number];

export interface ObservedRoute {
	routeId: string;
	transport: 'api' | 'cli-segment';
	vendor: string | null;
	model: string | null;
	modelRevision: string | null;
}

export interface RouteObservation {
	operationId: string;
	attemptId: string | null;
	taskId: string | null;
	kind: 'api-call' | 'cli-segment' | 'operation';
	execution: 'started' | 'not-started' | 'unknown';
	outcome: string;
	observed: ObservedRoute | null;
	startedAt: string | null;
	elapsedMs: number | null;
	inputTokens: number | null;
	outputTokens: number | null;
	usage: string | null;
	estimateMicrousd: number | null;
	activeExposureMicrousd: number | null;
	holdMicrousd: number | null;
	confirmedBillingMicrousd: null;
	apiCalls: number | null;
	engineAttempt: number | null;
	engineAttemptId: string | null;
	entry: string | null;
	requestedAt: string | null;
}

export const routeOperationIntent = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	operationId: z.string().min(1), taskId: z.string().min(1),
	engineAttempt: z.number().int().positive(), engineAttemptId: z.uuid().optional(),
	phase: z.literal('implementation'), entry: z.enum(['minimal-executor', 'preflight-repair', 'quality-correction']),
});
export const routeOperationNondispatch = z.strictObject({
	schemaVersion: z.literal('1.0.0'), operationId: z.string().min(1),
	reason: z.enum(['assessment-failed', 'attempt-not-admitted']),
});
type OperationIntent = z.infer<typeof routeOperationIntent> & { requestedAt: string; denied: boolean };

function emptyObservation(operationId: string, taskId: string | null): RouteObservation {
	return {
		operationId, taskId, attemptId: null, kind: 'operation', execution: 'unknown', outcome: 'unknown',
		observed: null, startedAt: null, elapsedMs: null, inputTokens: null, outputTokens: null, usage: null,
		estimateMicrousd: null, activeExposureMicrousd: null, holdMicrousd: null,
		confirmedBillingMicrousd: null, apiCalls: null, engineAttempt: null, engineAttemptId: null, entry: null, requestedAt: null,
	};
}

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export function projectRouteObservations(
	operations: readonly RuntimeOperation[],
	ledger: LedgerEnvelope | null,
	intents: readonly OperationIntent[] = [],
): RouteObservation[] {
	const known = new Map(operations.map(operation => [operation.operationId, operation]));
	const covered = new Set<string>();
	const rows: RouteObservation[] = [];
	for (const attempt of ledger?.attempts ?? []) {
		const operation = known.get(attempt.operationId);
		const attribution = ledger?.operations[attempt.operationId]?.attribution;
		if (attempt.consumer !== 'agent-sdlc' || operation?.synthetic ||
			(operation?.roleId ?? attribution?.roleId) !== 'implementer') continue;
		const started = !attempt.executionProvenFalse && attempt.charge.physicalCalls > 0;
		const cost = typeof attempt.charge.costMicrousd === 'number' ? attempt.charge.costMicrousd : null;
		const held = attempt.outcome === 'recovery_charged';
		rows.push({
			...emptyObservation(attempt.operationId, operation?.taskId ?? (isString(attribution?.taskId) ? attribution.taskId : null)),
			kind: 'api-call', attemptId: attempt.attemptId,
			execution: attempt.executionProvenFalse ? 'not-started' : held || !started ? 'unknown' : 'started',
			outcome: attempt.outcome,
			observed: started && !held ? {
				routeId: attempt.routeId, transport: 'api', vendor: attempt.canonicalVendor,
				model: attempt.model, modelRevision: attempt.providerModelVersion ?? null,
			} : null,
			startedAt: started && !held ? attempt.startedAt : null,
			elapsedMs: started && !held ? attempt.durationMs : null,
			inputTokens: started ? attempt.charge.promptTokens : null,
			outputTokens: started ? attempt.charge.completionTokens : null,
			usage: attempt.usageSource, estimateMicrousd: held ? null : cost, holdMicrousd: held ? cost : null,
			apiCalls: held ? null : attempt.charge.physicalCalls,
		});
		covered.add(attempt.operationId);
	}
	for (const reservation of ledger?.reservations ?? []) {
		const operation = known.get(reservation.operationId);
		const attribution = ledger?.operations[reservation.operationId]?.attribution;
		if (reservation.consumer !== 'agent-sdlc' || operation?.synthetic ||
			(operation?.roleId ?? attribution?.roleId) !== 'implementer') continue;
		covered.add(reservation.operationId);
		rows.push({
			...emptyObservation(reservation.operationId, operation?.taskId ?? (isString(attribution?.taskId) ? attribution.taskId : null)),
			kind: 'api-call', attemptId: reservation.attemptId, outcome: 'reserved',
			activeExposureMicrousd: typeof reservation.charge.costMicrousd === 'number' ? reservation.charge.costMicrousd : null,
		});
	}
	const implementation = ledger?.implementation;
	for (const segment of Object.values(implementation?.segments ?? {})) {
		covered.add(segment.operationId);
		const started = segment.dispatchedAtMs;
		const estimate = 'estimateMicrousd' in segment.usage ? segment.usage.estimateMicrousd : null;
		const exposure = Math.max(estimate ?? 0, segment.reservationMicrousd);
		const unspent = segment.usage.kind === 'proven-no-execution';
		const settled = segment.closure && segment.usage.kind === 'complete';
		const held = !unspent && !settled && (segment.closure || segment.reason === 'held' || segment.recoveryRequested);
		rows.push({
			...emptyObservation(segment.operationId, segment.lease.taskId),
			kind: 'cli-segment', attemptId: segment.lease.attemptId,
			execution: unspent ? 'not-started' : started === undefined ? 'unknown' : 'started',
			outcome: segment.reason ?? 'open',
			observed: implementation && started !== undefined ? {
				routeId: implementation.binding.routeId, transport: 'cli-segment',
				vendor: segment.observation?.canonicalVendor ?? null, model: segment.observation?.model ?? null,
				modelRevision: null,
			} : null,
			startedAt: started === undefined ? null : new Date(started).toISOString(),
			elapsedMs: started === undefined || segment.endedAtMs === undefined ? null : segment.endedAtMs - started,
			inputTokens: 'inputTokens' in segment.usage ? segment.usage.inputTokens : null,
			outputTokens: 'outputTokens' in segment.usage ? segment.usage.outputTokens : null,
			usage: segment.usage.kind,
			estimateMicrousd: settled ? estimate : null,
			activeExposureMicrousd: !unspent && !settled && !held ? exposure : null,
			holdMicrousd: held ? exposure : null,
		});
	}
	for (const [operationId, denial] of Object.entries(implementation?.denials ?? {})) {
		if (covered.has(operationId)) continue;
		covered.add(operationId);
		rows.push({
			...emptyObservation(operationId, known.get(operationId)?.taskId ?? null),
			execution: 'not-started', outcome: `denied:${denial.reason}`,
		});
	}
	for (const op of operations) {
		if (op.synthetic || op.roleId !== 'implementer' || covered.has(op.operationId)) continue;
		rows.push({
			...emptyObservation(op.operationId, op.taskId),
			execution: op.status === 'succeeded' ? 'started' : 'unknown',
			outcome: op.status,
			observed: op.status === 'succeeded' && op.routeId && op.attemptedRoutes.length <= 1 ? {
				routeId: op.routeId, transport: 'api', vendor: op.provider, model: op.modelId, modelRevision: null,
			} : null,
			apiCalls: op.physicalAttempts,
		});
		covered.add(op.operationId);
	}
	const byId = new Map(intents.map(intent => [intent.operationId, intent]));
	for (const intent of intents) {
		if (!covered.has(intent.operationId) && !known.get(intent.operationId)?.synthetic) rows.push({
			...emptyObservation(intent.operationId, intent.taskId), outcome: 'requested',
		});
	}
	return rows.map(row => {
		const intent = byId.get(row.operationId);
		return intent ? {
			...row, engineAttempt: intent.engineAttempt, entry: intent.entry, requestedAt: intent.requestedAt,
			engineAttemptId: intent.engineAttemptId ?? null,
			...(intent.denied && row.kind === 'operation' && row.execution === 'unknown'
				? { execution: 'not-started' as const, outcome: 'not-admitted' } : {}),
		} : row;
	}).sort((a, b) => (a.startedAt ?? a.requestedAt ?? '').localeCompare(b.startedAt ?? b.requestedAt ?? '') ||
		a.operationId.localeCompare(b.operationId) || (a.attemptId ?? '').localeCompare(b.attemptId ?? ''));
}
