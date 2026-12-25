import { z } from 'zod';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { RUNTIME_SCHEMA_VERSION, sha256 } from '../policy/contracts.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import {
	type ImplementationAuthorizationCard, type SelectedAuthorizationState, resolvePinnedAuthorization, validatePinnedAuthorization,
} from '../policy/pinned-authorization.ts';

export function createAuthorizationInterrupt({
	runId, runtimeRevision, approvedSpecHash, baseCommitSha, candidateEnvelope, implementationRoute,
}: {
	runId: string; runtimeRevision: number; approvedSpecHash: string | null | undefined; baseCommitSha: string;
	candidateEnvelope?: unknown; implementationRoute?: ImplementationAuthorizationCard;
}) {
	const stateHash = sha256({
		runId, runtimeRevision, approvedSpecHash, baseCommitSha, kind: 'authorization', implementationRoute,
	});
	const payload = Object.freeze({
		schemaVersion: RUNTIME_SCHEMA_VERSION,
		kind: 'authorization' as const,
		stateHash, approvedSpecHash, baseCommitSha, candidateEnvelope,
		...(implementationRoute ? { implementationRoute } : {}),
		expectedResponse: {
			schemaVersion: RUNTIME_SCHEMA_VERSION,
			interruptId: '<pending-interrupt-id>',
			stateHash,
			envelope: candidateEnvelope,
		},
	});
	const interruptId = sha256({ runId, kind: 'authorization', runtimeRevision, payload }).slice(0, 48);
	return Object.freeze({
		interruptId, stateHash,
		payload: Object.freeze({ ...payload, expectedResponse: { ...payload.expectedResponse, interruptId } }),
	});
}

const pinnedResponse = z.strictObject({
	schemaVersion: z.literal(RUNTIME_SCHEMA_VERSION),
	interruptId: z.string(),
	stateHash: z.string(),
	envelope: z.unknown(),
});

export function fillPinnedAuthorizationResponse(template: Record<string, unknown>, payload: Record<string, unknown>) {
	const parsed = pinnedResponse.safeParse(payload);
	if (!parsed.success || !parsed.data.envelope || typeof parsed.data.envelope !== 'object' ||
		Array.isArray(parsed.data.envelope)) {
		throw new SdlcError('INVALID_INPUT', 'Reply requires a versioned pinned authorization envelope');
	}
	if (parsed.data.interruptId !== template.interruptId || parsed.data.stateHash !== template.stateHash) {
		throw new SdlcError('STALE_RESPONSE', 'Reply does not match the current pinned authorization card');
	}
	assertAuthoritativeInputSafe(parsed.data.envelope, 'Pinned authorization envelope');
	return parsed.data;
}

export function validatePinnedAuthorizationAction(
	response: unknown, request: Record<string, unknown>, state: Partial<SelectedAuthorizationState>,
	rootDir: string | undefined, now: Date,
) {
	const parsed = pinnedResponse.safeParse(response);
	if (!parsed.success) throw new SdlcError('INVALID_INPUT', 'Pinned authorization requires a versioned response and envelope');
	const { runId, runtimeRevision, approvedSpecHash, taskManifestHash, implementationSelectionHash } = state;
	const route = request.implementationRoute;
	const base = request.baseCommitSha;
	if (!rootDir || !runId || runtimeRevision === undefined || !approvedSpecHash || !taskManifestHash || !implementationSelectionHash ||
		typeof base !== 'string' || !GIT_SHA.test(base) || !route || typeof route !== 'object' ||
		!('routeId' in route) || typeof route.routeId !== 'string') {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned authorization has no bound route card');
	}
	const selected = { runId, runtimeRevision, approvedSpecHash, taskManifestHash, implementationSelectionHash };
	const { card } = resolvePinnedAuthorization(rootDir, selected, route.routeId);
	const expected = createAuthorizationInterrupt({ runId, runtimeRevision, approvedSpecHash, baseCommitSha: base, implementationRoute: card });
	if (expected.stateHash !== parsed.data.stateHash || expected.interruptId !== parsed.data.interruptId ||
		sha256(expected.payload) !== sha256(request)) {
		throw new SdlcError('STALE_RESPONSE', 'Pinned authorization response does not match the current route card');
	}
	const envelope = validatePinnedAuthorization(parsed.data.envelope, rootDir, selected, base, now);
	assertAuthoritativeInputSafe(envelope, 'Pinned authorization envelope');
	return Object.freeze({ response: { ...parsed.data, envelope }, revisedDraft: null, envelope });
}
