import assert from 'node:assert/strict';
import test from 'node:test';
import { candidateReceiptHashes } from './pinned-preflight-source.ts';

const binding = (checkpointKind, taskPlanHash = 'plan') => ({ checkpointKind, approvedSpecHash: 'spec', taskPlanHash });

test('the final candidate is proven by the receipts of every accepted slice of the same plan', () => {
	const closures = [
		{ status: 'accepted', binding: binding('slice'), receiptHashes: ['one'] },
		{ status: 'accepted', binding: binding('slice'), receiptHashes: ['two'] },
		{ status: 'reviewing', binding: binding('slice'), receiptHashes: ['pending'] },
		{ status: 'accepted', binding: binding('slice', 'other'), receiptHashes: ['foreign'] },
	];
	const runtime = { runtimeStore: { quality: { listClosures: () => closures } } };
	const context = { closure: { binding: binding('slice'), receiptHashes: ['two'] } };
	assert.deepEqual(candidateReceiptHashes(runtime, 'run', context).sort(), ['one', 'two']);
});
