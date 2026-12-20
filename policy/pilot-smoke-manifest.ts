import { z } from 'zod';
import { GIT_SHA, HASH_PATTERN, RUN_ID_PATTERN, sha256 } from './contracts/primitives.ts';
import { SdlcError } from './errors.ts';

const hash = z.string().regex(HASH_PATTERN);
const fullCommit = z.string().regex(GIT_SHA);
const runId = z.string().regex(RUN_ID_PATTERN);
const operationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const positiveInt = z.number().int().positive();
const operation = z.strictObject({
	runId,
	operationId,
	inputHash: hash,
	reserveEstimatedMicrousd: positiveInt,
});

export const PILOT_SMOKE_PROBE = Object.freeze({
	model: 'gpt-6.2-sol',
	reasoningEffort: 'low',
	prompt: 'Synthetic identity probe. Return a JSON object with summary "offline smoke".',
	outputSchema: Object.freeze({
		type: 'object', additionalProperties: false,
		properties: Object.freeze({ summary: Object.freeze({ type: 'string' }) }),
		required: Object.freeze(['summary']),
	}),
	apiProfile: 'agent-sdlc-default',
	apiRoute: 'openai-compatible-quality',
	codexRoute: 'codex',
	policyPath: 'policy/default-policy.json',
	apiCredentialEnv: 'OPENAI_API_KEY',
	codexCredentialEnv: 'CODEX_API_KEY',
	tools: 'no-product-tools-or-mcp',
	apiMaxCompletionTokens: 32,
	observedExchangesPerArm: 1,
	order: Object.freeze(['api', 'codex'] as const),
});

export function pilotSmokeApiRequest({ runId, operationId }: { runId: string; operationId: string }) {
	const probe = PILOT_SMOKE_PROBE;
	return {
		schemaVersion: '1.0.0',
		runId, operationId, consumer: 'agent-sdlc', profile: probe.apiProfile,
		attribution: { phase: 'smoke' },
		prompt: probe.prompt, structuredOutputSchema: probe.outputSchema,
		routingConstraints: { requiredCapabilities: ['structured-output'] },
		requestedLimits: { maxCompletionTokens: probe.apiMaxCompletionTokens },
	};
}

const smokeRouteSchema = z.object({
	id: z.literal(PILOT_SMOKE_PROBE.apiRoute),
	provider: z.literal('openai-compatible'),
	canonicalVendor: z.literal('openai'),
	model: z.literal(PILOT_SMOKE_PROBE.model),
	enabled: z.literal(true),
	metered: z.literal(true),
	baseUrl: z.url({ protocol: /^https$/u }),
	credentialEnv: z.literal(PILOT_SMOKE_PROBE.apiCredentialEnv),
	reasoning: z.object({ effort: z.literal(PILOT_SMOKE_PROBE.reasoningEffort) }),
	capabilities: z.array(z.string()).refine(values => ['structured-output', 'usage', 'request-id'].every(value => values.includes(value))),
});

export function assertPilotSmokePolicy(bytes: Buffer): void {
	try {
		const { routes, profiles } = z.object({
			routes: z.array(z.object({ id: z.string() }).passthrough()),
			profiles: z.object({ [PILOT_SMOKE_PROBE.apiProfile]: z.object({
				consumer: z.literal('agent-sdlc'), routeIds: z.array(z.string()),
			}) }),
		}).parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
		const pinned = routes.filter(({ id }) => id === PILOT_SMOKE_PROBE.apiRoute);
		if (pinned.length !== 1 || !smokeRouteSchema.safeParse(pinned[0]).success ||
			!profiles[PILOT_SMOKE_PROBE.apiProfile].routeIds.includes(PILOT_SMOKE_PROBE.apiRoute)) {
			throw new TypeError('Expected one eligible smoke API route');
		}
	} catch (error) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Committed governor policy does not pin the expected metered smoke API route', {}, { cause: error });
	}
}

const manifestSchema = z.strictObject({
	kind: z.literal('pilot-smoke'),
	schemaVersion: z.literal('1.0.0'),
	sources: z.strictObject({ engineCommit: fullCommit, governorCommit: fullCommit }),
	policy: z.strictObject({ fileSha256: hash, effectivePolicyHash: hash }),
	budget: z.strictObject({
		scopeId: runId,
		deadlineAtMs: positiveInt,
		ceilingEstimatedMicrousd: positiveInt,
		acceptEstimatedNotHardBillingCap: z.literal(true),
	}),
	api: operation,
	codex: operation.extend({
		version: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
		executableSha256: hash,
		companionSha256: hash,
		launchConfigHash: hash,
	}),
});

export function preparePilotSmokeManifest(input: unknown, nowMs: number, approvedHash?: string) {
	const parsed = manifestSchema.safeParse(input);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new SdlcError('INVALID_CONTRACT', `Invalid pilot smoke manifest field: ${issue?.path.join('.') || '<root>'}`);
	}
	const manifest = parsed.data;
	const { api, codex, budget } = manifest;
	if (new Set([budget.scopeId, api.runId, codex.runId]).size !== 3 || api.operationId === codex.operationId ||
		api.reserveEstimatedMicrousd !== budget.ceilingEstimatedMicrousd - codex.reserveEstimatedMicrousd) {
		throw new SdlcError('INVALID_CONTRACT', 'Pilot smoke requires distinct scope, run and operation IDs and an exact two-probe ceiling');
	}
	if (!Number.isSafeInteger(nowMs) || nowMs >= budget.deadlineAtMs) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot smoke deadline has expired');
	}
	const probe = PILOT_SMOKE_PROBE;
	const registration = {
		scopeId: budget.scopeId,
		policyHash: manifest.policy.effectivePolicyHash,
		smokePolicyFileSha256: manifest.policy.fileSha256,
		ceilingMicrousd: budget.ceilingEstimatedMicrousd,
		deadlineAtMs: budget.deadlineAtMs,
		members: [
			{ runId: api.runId, phase: 'smoke', profile: probe.apiProfile, routeId: probe.apiRoute, mode: 'api-call' },
			{ runId: codex.runId, phase: 'smoke', profile: probe.apiProfile, routeId: probe.codexRoute, mode: 'cli-segment' },
		],
		smokeOperations: [api, codex].map(({ runId, operationId, inputHash, reserveEstimatedMicrousd }) =>
			({ runId, operationId, inputHash, estimatedMicrousd: reserveEstimatedMicrousd })),
	};
	const registrationHash = sha256(registration);
	const manifestHash = sha256({ manifest, probe, registrationHash });
	if (approvedHash !== undefined && approvedHash !== manifestHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Approved digest does not match the pilot smoke manifest');
	}
	return { manifest, probe, registration, registrationHash, manifestHash, operatorDigestMatched: approvedHash !== undefined };
}

export function assertPilotSmokeDispatchPins(
	input: unknown,
	approvedHash: string,
	observed: { policyFileSha256: string; effectivePolicyHash: string; launchConfigHash: string; apiInputHash: string; codexInputHash: string; apiReserve: number },
	nowMs: number,
) {
	const prepared = preparePilotSmokeManifest(input, nowMs, approvedHash);
	const { manifest } = prepared;
	if (!prepared.operatorDigestMatched ||
		observed.policyFileSha256 !== manifest.policy.fileSha256 ||
		observed.effectivePolicyHash !== manifest.policy.effectivePolicyHash ||
		observed.launchConfigHash !== manifest.codex.launchConfigHash || observed.codexInputHash !== manifest.codex.inputHash ||
		observed.apiInputHash !== manifest.api.inputHash || observed.apiReserve !== manifest.api.reserveEstimatedMicrousd) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke dispatch pins differ from the approved operation, policy, launcher, reservation or deadline');
	}
	return prepared;
}
