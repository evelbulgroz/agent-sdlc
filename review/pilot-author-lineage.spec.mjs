import assert from 'node:assert/strict';
import test from 'node:test';
import { requiresPilotAuthorship, resolvePilotAuthorship } from './pilot-author-provenance.ts';
import { pilotAttemptBoundEvent, pilotContributionEvent, pilotLineageStartedEvent, pilotOperationId } from './pilot-author-lineage.ts';

const digest = (digit) => digit.repeat(64);
const tree = (digit) => digit.repeat(40);
const binding = { runId: '2026-12-18-lineage', runtimeRevision: 7 };
const anchor = {
	scopeId: 'pilot-budget', taskId: 'page-wire', baseTreeSha: tree('0'),
	approvedSpecHash: digest('a'), taskPlanHash: digest('b'),
};
const started = pilotLineageStartedEvent(binding, anchor);
const candidate = (treeSha) => ({ runId: binding.runId, ...anchor, treeSha });
const store = (events) => ({ listEvents: () => JSON.parse(JSON.stringify(events)) });

function step(attempt, parentTreeSha, treeSha, canonicalVendor) {
	const inputHash = digest('c');
	const request = { attempt, parentTreeSha, inputHash };
	const author = {
		scopeId: anchor.scopeId, attemptId: `governor-assigned-attempt-${attempt}`,
		operationId: pilotOperationId(binding.runId, anchor, attempt),
		canonicalVendor, roleId: 'implementer', inputHash, evidenceHash: digest('d'),
	};
	return [
		pilotAttemptBoundEvent(binding, anchor, request),
		pilotContributionEvent(binding, anchor, { ...request, treeSha, author }),
	];
}

test('assembled QA identity includes all ancestors of the exact tree, not authors from a discarded branch', () => {
	const first = step(1, tree('0'), tree('1'), 'openai');
	const discarded = step(2, tree('1'), tree('2'), 'anthropic');
	const retained = step(3, tree('1'), tree('3'), 'google');
	const history = [started, ...first, ...discarded, ...retained];
	assert.equal(requiresPilotAuthorship(store(history), binding.runId), true);
	const assembled = resolvePilotAuthorship(store(history), candidate(tree('3')));
	assert.deepEqual(assembled.vendors, ['openai', 'google']);
	assert.deepEqual(resolvePilotAuthorship(store([...history, ...retained]), candidate(tree('3'))), assembled);
	assert.notEqual(resolvePilotAuthorship(store(history), candidate(tree('2'))).hash, assembled.hash);
	assert.notEqual(pilotOperationId(binding.runId, anchor, 1), pilotOperationId(binding.runId, anchor, 2));
});

test('lineage blocks an unresolved launch, unknown tree, missing anchor or different frozen plan', () => {
	const [intent, receipt] = step(1, tree('0'), tree('1'), 'openai');
	for (const [history, target] of [
		[[started], candidate(tree('0'))],
		[[started, intent], candidate(tree('1'))],
		[[intent, receipt], candidate(tree('1'))],
		[[started, receipt], candidate(tree('1'))],
		[[started, intent, receipt], candidate(tree('9'))],
		[[started, intent, receipt], { ...candidate(tree('1')), taskPlanHash: digest('f') }],
	]) {
		assert.throws(() => resolvePilotAuthorship(store(history), target), { code: 'AUTHOR_VENDOR_UNKNOWN' });
	}
});

test('lineage refuses altered requests, receipt input mismatches and competing proofs for the same tree', () => {
	const [intent, receipt] = step(1, tree('0'), tree('1'), 'openai');
	const overlap = step(2, tree('0'), tree('1'), 'google');
	const [nextIntent, nextReceipt] = step(2, tree('1'), tree('2'), 'google');
	for (const history of [
		[started, intent, { ...intent, payload: { ...intent.payload, inputHash: digest('f') } }, receipt],
		[started, { ...intent, payload: { ...intent.payload, inputHash: digest('f') } }, receipt],
		[started, intent, { ...receipt, payload: { ...receipt.payload, author: { ...receipt.payload.author, operationId: 'other' } } }],
		[started, intent, receipt, ...overlap],
		[started, intent, receipt, nextIntent, { ...nextReceipt, payload: {
			...nextReceipt.payload, author: { ...nextReceipt.payload.author, attemptId: receipt.payload.author.attemptId },
		} }],
	]) {
		assert.throws(() => resolvePilotAuthorship(store(history), candidate(tree('1'))), { code: 'AUTHOR_VENDOR_UNKNOWN' });
	}
});
