import { z } from 'zod';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { CODE_AUTHOR_ROLES } from './author-vendor.ts';

const STARTED = 'PILOT_LINEAGE_STARTED';
const ATTEMPT = 'PILOT_ATTEMPT_BOUND';
const CONTRIBUTION = 'PILOT_CONTRIBUTION_RECORDED';
const HASH = z.string().regex(/^[0-9a-f]{64}$/);
const TREE = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const ID = z.string().min(1).max(256).refine((id) => id === id.trim());
const MAX_CONTRIBUTIONS = 256;
export const PilotAuthorReceiptSchema = z.strictObject({
	canonicalVendor: z.enum(['openai', 'anthropic', 'google', 'xai', 'deepseek', 'meta']),
	scopeId: ID,
	attemptId: ID,
	operationId: ID,
	inputHash: HASH,
	evidenceHash: HASH,
	roleId: z.enum(CODE_AUTHOR_ROLES),
});

const Anchor = z.strictObject({
	scopeId: ID,
	taskId: ID,
	baseTreeSha: TREE,
	approvedSpecHash: HASH,
	taskPlanHash: HASH,
});
const Attempt = z.strictObject({
	anchorHash: HASH,
	parentTreeSha: TREE,
	attempt: z.number().int().min(1).max(MAX_CONTRIBUTIONS),
	inputHash: HASH,
});
const Edge = Attempt.extend({
	treeSha: TREE,
	author: PilotAuthorReceiptSchema,
});
type Anchor = z.infer<typeof Anchor>;
type Attempt = z.infer<typeof Attempt>;
type Edge = z.infer<typeof Edge>;
type EventBinding = { runId: string; runtimeRevision: number };
type Event = { eventType: string; payload: unknown };

function fail(): never {
	throw new SdlcError('AUTHOR_VENDOR_UNKNOWN', 'Exact candidate pilot lineage is missing or inconsistent');
}

export function pilotOperationId(runId: string, anchor: Pick<Anchor, 'scopeId' | 'taskId'>, attempt: number) {
	const key = sha256({ version: 1, runId, scopeId: anchor.scopeId, taskId: anchor.taskId, attempt });
	return `pilot-implement-${key}`;
}

export function pilotLineageStartedEvent(binding: EventBinding, input: Anchor) {
	const payload = Anchor.parse(input);
	return createEvent({ ...binding, eventType: STARTED, causalId: 'pilot-lineage-started', payload });
}

export function pilotAttemptBoundEvent(binding: EventBinding, input: Anchor, attempt: Omit<Attempt, 'anchorHash'>) {
	const payload = Attempt.parse({ ...attempt, anchorHash: sha256(Anchor.parse(input)) });
	return createEvent({
		...binding, eventType: ATTEMPT, causalId: `pilot-attempt-bound-${payload.attempt}`, payload,
	});
}

function isBound(runId: string, anchor: Anchor, edge: Edge): boolean {
	return edge.anchorHash === sha256(anchor) &&
		edge.author.scopeId === anchor.scopeId &&
		edge.author.operationId === pilotOperationId(runId, anchor, edge.attempt) &&
		edge.author.inputHash === edge.inputHash &&
		edge.parentTreeSha !== edge.treeSha &&
		edge.treeSha !== anchor.baseTreeSha &&
		edge.parentTreeSha.length === anchor.baseTreeSha.length &&
		edge.treeSha.length === anchor.baseTreeSha.length;
}

/** Call only for a trusted, settled operation whose applied parent and child trees were independently measured. */
export function pilotContributionEvent(binding: EventBinding, input: Anchor, contribution: Omit<Edge, 'anchorHash'>) {
	const anchor = Anchor.parse(input);
	const payload = Edge.parse({ ...contribution, anchorHash: sha256(anchor) });
	if (!isBound(binding.runId, anchor, payload)) fail();
	return createEvent({
		...binding, eventType: CONTRIBUTION, causalId: `pilot-contribution-${payload.author.operationId}`, payload,
	});
}

export function hasPilotLineage(events: readonly Event[]): boolean {
	return events.some(({ eventType }) => eventType === STARTED || eventType === ATTEMPT || eventType === CONTRIBUTION);
}

export function resolvePilotLineage(events: readonly Event[], candidate: {
	runId: string;
	treeSha?: string | null;
	approvedSpecHash?: string | null;
	taskPlanHash?: string | null;
}) {
	const byTree = new Map<string, Edge>();
	const byAttempt = new Map<number, Edge>();
	const governorAttempts = new Set<string>();
	const reserved = new Map<number, Attempt>();
	let lastAttempt = 0;
	let anchor: Anchor | undefined;
	for (const event of events) {
		if (event.eventType === STARTED) {
			const parsed = Anchor.safeParse(event.payload);
			if (!parsed.success || (anchor && sha256(anchor) !== sha256(parsed.data))) fail();
			anchor = parsed.data;
		} else if (event.eventType === ATTEMPT) {
			const parsed = Attempt.safeParse(event.payload);
			if (!anchor || !parsed.success || parsed.data.anchorHash !== sha256(anchor)) fail();
			const attempt = parsed.data;
			const prior = reserved.get(attempt.attempt);
			if (prior) {
				if (sha256(prior) !== sha256(attempt)) fail();
				continue;
			}
			if (attempt.attempt !== lastAttempt + 1 || reserved.size !== byAttempt.size ||
				(attempt.parentTreeSha !== anchor.baseTreeSha && !byTree.has(attempt.parentTreeSha))) fail();
			reserved.set(attempt.attempt, attempt);
			lastAttempt = attempt.attempt;
		} else if (event.eventType === CONTRIBUTION) {
			const parsed = Edge.safeParse(event.payload);
			if (!anchor || !parsed.success || !isBound(candidate.runId, anchor, parsed.data)) fail();
			const edge = parsed.data;
			const attempt = reserved.get(edge.attempt);
			if (!attempt || attempt.inputHash !== edge.inputHash || attempt.parentTreeSha !== edge.parentTreeSha) fail();
			const sameAttempt = byAttempt.get(edge.attempt);
			const sameTree = byTree.get(edge.treeSha);
			if (sameAttempt || sameTree) {
				if (!sameAttempt || !sameTree || sha256(sameAttempt) !== sha256(edge) || sha256(sameTree) !== sha256(edge)) fail();
				continue;
			}
			if (governorAttempts.has(edge.author.attemptId)) fail();
			governorAttempts.add(edge.author.attemptId);
			byTree.set(edge.treeSha, edge);
			byAttempt.set(edge.attempt, edge);
		}
	}
	if (!anchor || reserved.size !== byAttempt.size || !candidate.treeSha || anchor.approvedSpecHash !== candidate.approvedSpecHash ||
		anchor.taskPlanHash !== candidate.taskPlanHash) fail();
	let cursor = candidate.treeSha;
	const retained: Edge[] = [];
	while (cursor !== anchor.baseTreeSha) {
		const edge = byTree.get(cursor);
		if (!edge) fail();
		retained.push(edge);
		cursor = edge.parentTreeSha;
	}
	if (retained.length === 0) fail();
	retained.reverse();
	return {
		hash: sha256({ anchor, treeSha: candidate.treeSha, retained }),
		vendors: [...new Set(retained.map(({ author }) => author.canonicalVendor))],
	};
}
