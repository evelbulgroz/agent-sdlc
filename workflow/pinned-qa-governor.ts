import type { LedgerEnvelope } from '@evelbulgroz/model-usage-govenor/ledger';
import { normalizedOperationInput, operationInputHash, type NormalizedOperationRequest } from '@evelbulgroz/model-usage-govenor/policy';
import { z } from 'zod';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import type { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { canonicalizeAuthorVendor } from '../review/author-vendor.ts';
import type { CriticGovernorLike, CriticGovernorResult } from '../review/critic-review.ts';

export interface PinnedGovernedQaPort {
	execute(raw: Record<string, unknown>, authorize: (request: NormalizedOperationRequest) => boolean, signal: AbortSignal): Promise<CriticGovernorResult>;
	readonly readLedger: (runId: string) => LedgerEnvelope | undefined;
}

export const pinnedQaIntent = z.strictObject({
	kind: z.enum(['pinned-slice-qa-dispatch', 'pinned-final-review-dispatch']),
	handoffHash: z.string().regex(HASH_PATTERN),
	stateHash: z.string().regex(HASH_PATTERN), requestHash: z.string().regex(HASH_PATTERN), operationId: z.string().min(1),
});
type Intent = z.infer<typeof pinnedQaIntent>;
interface GovernedQaProof {
	route: { routeId: string; provider: string; model: string; canonicalVendor: string };
	usageRecordIds: readonly string[];
	outputHash: string;
	attemptHash: string;
	operationId: string;
	requestHash: string;
	bindingDigest: string;
}

function deny(reason = 'PINNED_QA_IDENTITY_UNVERIFIED'): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned slice QA governor evidence is unavailable', { reason });
}

export function readGovernedQaProof(port: PinnedGovernedQaPort, key: {
	runId: string; bindingDigest: string; authorVendor: string; intent: Intent;
}): GovernedQaProof {
	const { runId, bindingDigest, authorVendor, intent: { operationId, requestHash } } = key;
	const ledger = port.readLedger(runId);
	const operation = ledger?.operations[operationId];
	const route = operation?.route;
	const vendor = route?.canonicalVendor;
	if (ledger?.runId !== runId || ledger.implementation?.digest !== bindingDigest ||
		operation?.state !== 'succeeded' || operation.inputHash !== requestHash ||
		operation.consumer !== 'agent-sdlc' || operation.profile !== 'critic-review' ||
		operation.attribution.phase !== 'qa' || operation.attribution.roleId !== 'critic-reviewer' ||
		!route?.routeId || !route.provider || !route.model || route.model === 'unknown' || !vendor ||
		canonicalizeAuthorVendor(vendor) !== vendor || vendor === authorVendor ||
		ledger.reservations.some(item => item.operationId === operationId)) return deny();
	const attempts = ledger.attempts.filter(item => item.operationId === operationId);
	const successful = attempts.filter(item => item.outcome === 'succeeded');
	const usageRecordIds = operation.usageRecordIds;
	if (successful.length !== 1 || attempts.at(-1) !== successful[0] || attempts.length !== usageRecordIds.length ||
		new Set(usageRecordIds).size !== attempts.length ||
		sha256(attempts.map(item => item.usageRecordId).sort()) !== sha256([...usageRecordIds].sort()) ||
		attempts.some(item => item.canonicalVendor !== vendor || item.routeId !== route.routeId ||
			item.provider !== route.provider || item.model !== route.model ||
			item.consumer !== operation.consumer || item.profile !== operation.profile) ||
		successful[0].executionProvenFalse || successful[0].charge.physicalCalls !== 1 ||
		operation.output === undefined) return deny();
	return { route, usageRecordIds, outputHash: sha256(operation.output),
		attemptHash: sha256(attempts), operationId, requestHash, bindingDigest };
}

export function pinnedQaDispatch({ store, runId, runtimeRevision, handoffHash, stateHash, bindingDigest, authorVendor, deadlineAtMs, signal,
	requestKey, reservationId, intent, read, durable, now, synthetic, governed, kind = 'pinned-slice-qa-dispatch',
}: {
	store: RuntimeStore; runId: string; runtimeRevision: number; handoffHash: string; stateHash: string;
	bindingDigest: string; authorVendor: string; requestKey: string; reservationId: string;
	deadlineAtMs: number; signal: AbortSignal;
	intent: () => Intent | null; read: () => unknown; durable: () => void; now: () => Date;
	synthetic?: CriticGovernorLike; governed?: PinnedGovernedQaPort;
	kind?: 'pinned-slice-qa-dispatch' | 'pinned-final-review-dispatch';
}): CriticGovernorLike {
	return {
		synthetic: !governed,
		getRunOperations: () => ({}),
		getRunUsageLedger: governed?.readLedger,
		async execute(raw): Promise<CriticGovernorResult> {
			const request = normalizedOperationInput(raw);
			durable();
			const saved = store.transaction(() => {
				read();
				const charge = store.quality.getQaDispatchIntent(runId, reservationId);
				const held = store.quality.getBudget(runId)?.reservations.some(item =>
					item.operationId === reservationId && item.status === 'reserved');
				if (intent() || !held || charge?.governorOperationId !== request.operationId ||
					request.runId !== runId || request.consumer !== 'agent-sdlc' || request.profile !== 'critic-review' ||
					request.attribution.phase !== 'qa' || request.attribution.roleId !== 'critic-reviewer' ||
					request.implementationAttempt || request.implementationBindingRef || request.routingConstraints.exactRouteId ||
					sha256(request.routingConstraints.excludedVendors) !== sha256([authorVendor])) return deny();
				assertAuthoritativeInputSafe(request.prompt, 'Pinned QA prompt');
				const payload = pinnedQaIntent.parse({ kind, handoffHash, stateHash,
					requestHash: operationInputHash(request), operationId: request.operationId });
				store.appendEvent(createEvent({ eventType: 'MODEL_OPERATION_REQUESTED', runId, runtimeRevision,
					causalId: requestKey, input: payload, payload, now: now() }));
				return payload;
			});
			let used = false;
			const authorize = (candidate: NormalizedOperationRequest) => {
				if (used || signal.aborted || operationInputHash(candidate) !== saved.requestHash ||
					sha256(intent()) !== sha256(saved)) return false;
				read();
				used = true;
				return true;
			};
			const remaining = Math.min(2_147_483_647, deadlineAtMs - now().getTime());
			if (remaining <= 0) return deny();
			const result = governed
				? await governed.execute(raw, authorize, AbortSignal.any([signal, AbortSignal.timeout(remaining)]))
				: await (synthetic ?? deny()).execute(raw);
			const vendor = result.route?.canonicalVendor;
			if (result.operationId !== request.operationId || !vendor || canonicalizeAuthorVendor(vendor) !== vendor ||
				vendor === authorVendor || !result.route?.model || result.route.model === 'unknown') return deny();
			read();
			if (!governed) {
				if (result.usageRecordIds?.length) return deny();
			} else {
				if (!used) return deny();
				const proof = readGovernedQaProof(governed, { runId, bindingDigest, authorVendor, intent: saved });
				if (proof.route.canonicalVendor !== vendor || proof.route.routeId !== result.route.routeId ||
					proof.route.model !== result.route.model || proof.route.provider !== result.route.provider ||
					result.output === undefined || proof.outputHash !== sha256(result.output) ||
					!result.usageRecordIds || sha256([...proof.usageRecordIds].sort()) !== sha256([...result.usageRecordIds].sort())) return deny();
			}
			return result;
		},
	};
}
