import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256 } from '../policy/contracts/primitives.ts';
import { PACKET_MAX_BYTES, PACKET_MAX_LINES } from '../policy/review-input-budget.ts';
import { promptPacketText } from './qa-slice-scope.ts';
import { compactedEvidenceBytes, checkpointReceiptRecords, packQualityEvidencePacket } from './quality-evidence-packing.ts';

const policy = { retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES } };
const cited = "test('shows @case AC-01.1', () => { assert.equal(1, 1); });\n";

function obligation(overrides = {}) {
	return {
		obligationId: 'obligation-1',
		criterionId: 'AC-01',
		caseId: 'AC-01.1',
		owner: { kind: 'slice', id: 'slice-one' },
		observableOutcome: 'The page renders.',
		setupAction: 'Open the page.',
		expectedResult: 'The page marker is present.',
		layer: 'unit',
		requiredCapabilities: [],
		implementationPaths: ['review/page.tsx'],
		testCases: [{ file: 'review/page.spec.mjs', caseKey: 'case-1' }],
		adapterBindingHash: 'a'.repeat(64),
		profileId: 'unit-profile',
		...overrides,
	};
}

function completion(caseFile = 'review/page.spec.mjs') {
	return {
		invocation: { status: 'completed' },
		receipt: { status: 'passed', dischargedObligationIds: ['obligation-1'] },
		report: {
			cases: [{
				file: caseFile, caseKey: 'case-1', obligationIds: ['obligation-1'],
				outcome: 'passed', exercisedCapabilities: [],
				attempts: [{ index: 0, outcome: 'passed', durationMs: 1 }],
			}],
		},
	};
}

function pack(files, obligations, packetPolicy = policy) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-compact-'));
	for (const [filePath, content] of Object.entries(files)) {
		const absolute = path.join(root, filePath);
		fs.mkdirSync(path.dirname(absolute), { recursive: true });
		fs.writeFileSync(absolute, content);
	}
	const packet = packQualityEvidencePacket({
		worktreeDir: root,
		obligations,
		receipts: [{ receiptHash: 'b'.repeat(64), completion: completion(obligations[0].testCases[0].file) }],
		policy: packetPolicy,
	});
	fs.rmSync(root, { recursive: true, force: true });
	return packet;
}

test('@ac AC-02 @case AC-02.1 compacted obligation prose fits under the packet ceiling', () => {
	const implementation = 'a'.repeat(32);
	assert.equal(Buffer.byteLength(implementation), 32);
	const obligations = [obligation({ observableOutcome: 'a'.repeat(70000) })];
	const packet = pack({
		'review/page.tsx': implementation,
		'review/page.spec.mjs': cited,
	}, obligations);
	assert.equal(packet.status, 'complete', packet.reason ?? '');
	assert.ok(packet.byteCount <= PACKET_MAX_BYTES);
	assert.ok(packet.byteCount < Buffer.byteLength(packet.text));
});

test('@ac AC-02 @case AC-02.2 compacting a packet twice returns the same text and hash', () => {
	const packet = pack({
		'review/page.tsx': 'export const page = 1\n',
		'review/page.spec.mjs': cited,
	}, [obligation()]);
	assert.equal(packet.status, 'complete', packet.reason ?? '');
	const once = promptPacketText(packet.text, 'slice');
	const twice = promptPacketText(once, 'slice');
	assert.equal(twice, once);
	assert.equal(sha256(twice), sha256(once));
});

test('@ac AC-03 @case AC-03.1 a reserved file names the compacted bytes still unused', () => {
	const page = 'export const page = 1\n';
	const obligations = [obligation()];
	const receipts = [{ receiptHash: 'b'.repeat(64), completion: completion() }];
	const normalized = checkpointReceiptRecords(receipts);
	const used = compactedEvidenceBytes(
		[{ path: 'review/page.tsx', content: page }],
		obligations,
		['review/page.tsx'],
		normalized,
	);
	const unused = PACKET_MAX_BYTES - used;
	const raw = Buffer.byteLength(page);
	const source = `test('long @case AC-01.1', () => {\nexpect(1).toBe('${'a'.repeat(PACKET_MAX_BYTES)}');\n});\n`;
	const packet = pack({
		'review/page.tsx': page,
		'review/page.spec.mjs': source,
	}, obligations);
	const reason = `Reserved files leave ${unused} serialized bytes, short of the obligated assertions for AC-01.1 in review/page.spec.mjs. Reserved files: review/page.tsx ${raw} bytes.`;
	assert.equal(packet.status, 'insufficient_evidence');
	assert.equal(packet.text, '');
	assert.deepEqual(packet.files, []);
	assert.equal(packet.reason, reason);
	assert.equal(packet.reason.includes('Obligated assertions exceed the packet remainder'), false);
});

test('@ac AC-03 @case AC-03.2 no reserved file keeps the old remainder sentence', () => {
	const source = `test('long @case AC-01.1', () => {\nexpect(1).toBe('${'a'.repeat(PACKET_MAX_BYTES)}');\n});\n`;
	const obligations = [obligation({
		implementationPaths: ['review/page.spec.mjs'],
		testCases: [{ file: 'review/page.spec.mjs', caseKey: 'case-1' }],
	})];
	const packet = pack({ 'review/page.spec.mjs': source }, obligations);
	assert.equal(packet.status, 'insufficient_evidence');
	assert.equal(packet.text, '');
	assert.deepEqual(packet.files, []);
	assert.equal(packet.reason, 'Obligated assertions exceed the packet remainder: AC-01.1 in review/page.spec.mjs');
});
