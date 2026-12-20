import { z } from 'zod';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { qaCheckpointAttemptKey } from './critic-budget.ts';
import { hasPilotLineage, PilotAuthorReceiptSchema, resolvePilotLineage } from './pilot-author-lineage.ts';

const REQUIRED = 'PILOT_AUTHORSHIP_REQUIRED';
const RECORDED = 'PILOT_CANDIDATE_AUTHORSHIP_RECORDED';
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const TREE = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const ID = z.string().min(1).max(256).refine((id) => id === id.trim());
const SCOPE = z.strictObject({ scopeId: ID });
const CANDIDATE = z.strictObject({
	scopeId: ID,
	treeSha: TREE,
	approvedSpecHash: HASH,
	taskPlanHash: HASH,
	authors: z.array(PilotAuthorReceiptSchema).min(1).max(256),
});

export interface PilotAuthorshipStore {
	listEvents?(runId: string): readonly { eventType: string; payload: unknown }[];
}

interface EventBinding {
	runId: string;
	runtimeRevision: number;
}

export function pilotAuthorshipRequiredEvent(binding: EventBinding, scopeId: string) {
	const payload = SCOPE.parse({ scopeId });
	return createEvent({ ...binding, eventType: REQUIRED, causalId: 'pilot-authorship-required', payload });
}

function isConsistent(candidate: z.infer<typeof CANDIDATE>) {
	return candidate.authors.every((author) => author.scopeId === candidate.scopeId) &&
		new Set(candidate.authors.map(({ attemptId }) => attemptId)).size === candidate.authors.length &&
		new Set(candidate.authors.map(({ operationId }) => operationId)).size === candidate.authors.length;
}

/** The trusted candidate assembler supplies every retained code author, including earlier attempts. */
export function pilotCandidateAuthorshipEvent(binding: EventBinding, input: z.input<typeof CANDIDATE>) {
	const payload = CANDIDATE.parse(input);
	if (!isConsistent(payload)) throw new SdlcError('POLICY_VIOLATION', 'Inconsistent pilot author receipts');
	payload.authors.sort((a, b) => a.attemptId.localeCompare(b.attemptId));
	return createEvent({
		...binding, eventType: RECORDED, causalId: `pilot-authorship-${payload.treeSha}`, payload,
	});
}

export function requiresPilotAuthorship(store: PilotAuthorshipStore, runId: string): boolean {
	const events = store.listEvents?.(runId) ?? [];
	return hasPilotLineage(events) || events.some(({ eventType }) => eventType === REQUIRED || eventType === RECORDED);
}

export function resolvePilotAuthorship(store: PilotAuthorshipStore, candidate: {
	runId: string;
	treeSha?: string | null;
	approvedSpecHash?: string | null;
	taskPlanHash?: string | null;
}) {
	const events = store.listEvents?.(candidate.runId) ?? [];
	const marker = events.filter(({ eventType }) => eventType === REQUIRED);
	const records = events.filter(({ eventType }) => eventType === RECORDED);
	if (hasPilotLineage(events)) {
		if (marker.length > 0 || records.length > 0) {
			throw new SdlcError('AUTHOR_VENDOR_UNKNOWN', 'Pilot candidate has mixed authorship record formats');
		}
		return resolvePilotLineage(events, candidate);
	}
	if (marker.length === 0 && records.length === 0) return null;
	const scopes = marker.map(({ payload }) => SCOPE.safeParse(payload));
	const scopeId = scopes[0]?.data?.scopeId;
	const parsed = records.map(({ payload }) => CANDIDATE.safeParse(payload));
	const matching = parsed.flatMap((record) =>
		record.success && record.data.treeSha === candidate.treeSha ? [record.data] : []);
	const authorRecord = matching[0];
	if (!scopeId || scopes.some((scope) => !scope.success || scope.data.scopeId !== scopeId) ||
		parsed.some((record) => !record.success || record.data.scopeId !== scopeId || !isConsistent(record.data)) ||
		!authorRecord || matching.some((record) => sha256(record) !== sha256(authorRecord)) ||
		authorRecord.approvedSpecHash !== candidate.approvedSpecHash || authorRecord.taskPlanHash !== candidate.taskPlanHash) {
		throw new SdlcError('AUTHOR_VENDOR_UNKNOWN', 'Exact candidate pilot authorship is missing or inconsistent');
	}
	return {
		hash: sha256(authorRecord),
		vendors: [...new Set(authorRecord.authors.map(({ canonicalVendor }) => canonicalVendor))],
	};
}

export function resolveCheckpointQaIdentity(
	store: PilotAuthorshipStore,
	candidate: Parameters<typeof qaCheckpointAttemptKey>[0] & { runId: string },
) {
	const baseAttemptKey = qaCheckpointAttemptKey(candidate);
	const authorship = resolvePilotAuthorship(store, candidate);
	return { authorship, attemptKey: authorship ? `qa:pilot:${sha256([baseAttemptKey, authorship.hash])}` : baseAttemptKey };
}
