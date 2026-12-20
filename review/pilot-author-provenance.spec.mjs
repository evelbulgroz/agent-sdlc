import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	pilotAuthorshipRequiredEvent,
	pilotCandidateAuthorshipEvent,
	resolvePilotAuthorship,
} from './pilot-author-provenance.ts';

const h = (char) => char.repeat(64);
const scopeId = 'pilot-scope';
const run = { runId: '2026-12-01-pilot-provenance-fixture', runtimeRevision: 7 };
const candidate = {
	scopeId, treeSha: 'b'.repeat(40), approvedSpecHash: h('c'), taskPlanHash: h('d'),
	authors: [{
		scopeId, canonicalVendor: 'openai', attemptId: 'attempt-1', operationId: 'op-1',
		inputHash: h('e'), evidenceHash: h('f'), roleId: 'implementer',
	}, {
		scopeId, canonicalVendor: 'google', attemptId: 'attempt-2', operationId: 'op-2',
		inputHash: h('1'), evidenceHash: h('2'), roleId: 'repairer',
	}],
};
const marker = pilotAuthorshipRequiredEvent(run, scopeId);
const event = pilotCandidateAuthorshipEvent(run, candidate);
const store = (...events) => ({
	listEvents: (runId) => {
		assert.equal(runId, run.runId);
		return events;
	},
});

test('resolves every retained author for the exact marked candidate, not the spec author', () => {
	const bound = { ...run, ...candidate, authorVendor: 'anthropic' };
	const first = resolvePilotAuthorship(store(marker, event), bound);
	assert.deepEqual(first.vendors, ['openai', 'google']);
	assert.match(first.hash, /^[a-f0-9]{64}$/);
	const reordered = pilotCandidateAuthorshipEvent(run, { ...candidate, authors: [...candidate.authors].reverse() });
	assert.deepEqual(resolvePilotAuthorship(store(marker, reordered), bound), first);
	assert.equal(resolvePilotAuthorship(store(), bound), null);
});

test('rejects missing, stale, malformed, and conflicting candidate provenance', () => {
	const bound = { ...run, ...candidate };
	const conflict = pilotCandidateAuthorshipEvent(run, { ...candidate, authors: candidate.authors.slice(1) });
	for (const source of [
		store(marker), store(event), store(marker, { ...event, payload: null }),
		store(marker, { ...event, payload: { ...candidate, authors: [] } }), store(marker, event, conflict),
	]) {
		assert.throws(() => resolvePilotAuthorship(source, bound), { code: 'AUTHOR_VENDOR_UNKNOWN' });
	}
	for (const change of [{ treeSha: '' }, { treeSha: '0'.repeat(40) }, { taskPlanHash: h('a') }, { approvedSpecHash: null }]) {
		assert.throws(() => resolvePilotAuthorship(store(marker, event), { ...bound, ...change }), { code: 'AUTHOR_VENDOR_UNKNOWN' });
	}
});

test('does not accept duplicate attempts, foreign scopes, or non-canonical model claims', () => {
	const [author] = candidate.authors;
	for (const authors of [
		[author, { ...author, operationId: 'op-2' }],
		[{ ...author, scopeId: 'foreign-scope' }],
		[{ ...author, canonicalVendor: 'gpt-fixture' }],
	]) {
		assert.throws(() => pilotCandidateAuthorshipEvent(run, { ...candidate, authors }));
	}
});
