import crypto from 'node:crypto';
import { timedSpan } from '../persistence/run-spans.ts';
import type {
	GovernorLike, LoadedImplementerRole, MinimalExecutorInput, MinimalRuntimeStoreLike,
} from './minimal-executor-types.ts';
import { assessRouteAttempt } from './route-attempt-intent.ts';

export function buildImplementationRequest(
	input: MinimalExecutorInput, loaded: LoadedImplementerRole, prompt: string,
	blocks: readonly string[], schema: Record<string, unknown>, attempt: number, step: number, feedback: string,
) {
	const role = loaded.role;
	const cacheTail = Boolean(feedback) && blocks.length > 1;
	const preferredRouteIds = (process.env.AGENT_SDLC_PREFERRED_ROUTES ?? '').split(',').map(routeId => routeId.trim()).filter(Boolean);
	const failoverCap = Number.parseInt(process.env.AGENT_SDLC_MAX_ROUTE_FAILOVERS ?? '', 10);
	const requestedLimits = Number.isSafeInteger(failoverCap) && failoverCap >= 0
		? { ...role.requestedLimits, maxFailovers: Math.min(role.requestedLimits.maxFailovers ?? failoverCap, failoverCap) }
		: role.requestedLimits;
	return {
		schemaVersion: '1.0.0',
		operationId: `minimal:${input.taskId}:${attempt}:${step}:${crypto.randomUUID()}`,
		runId: input.runId,
		consumer: 'agent-sdlc',
		profile: role.modelProfile,
		attribution: {
			taskId: input.taskId, nodeId: 'minimal-executor', roleId: 'implementer',
			generation: 0, nodeAttempt: attempt, phase: 'implementation',
		},
		prompt,
		...(blocks.length > 1 ? { promptBlocks: blocks } : {}),
		...(cacheTail ? { promptCacheBreakpoint: blocks.length - 2 } : {}),
		structuredOutputSchema: schema,
		routingConstraints: {
			requiredCapabilities: ['structured-output'],
			strategy: role.routingStrategy ?? 'balanced',
			...(role.minQualityTier != null ? { minQualityTier: role.minQualityTier } : {}),
			...(preferredRouteIds.length > 0 ? { preferredRouteIds } : {}),
		},
		requestedLimits,
	};
}

export async function dispatchImplementationOperation(
	store: MinimalRuntimeStoreLike | null,
	governor: GovernorLike,
	request: ReturnType<typeof buildImplementationRequest>,
	attempt: { id: string; step: number; entry: MinimalExecutorInput['routeEntry']; beforeDispatch: () => void },
) {
	await assessRouteAttempt(store, request, governor, attempt.id, attempt.entry, attempt.beforeDispatch);
	const { taskId, nodeAttempt } = request.attribution;
	return timedSpan(store, 'implementer', `${taskId} attempt ${nodeAttempt} step ${attempt.step}`, () => governor.execute(request));
}
