import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { excerptObligatedCases } from './obligation-case-excerpt.ts';
import { compactedEvidenceBytes, checkpointReceiptRecords, packQualityEvidencePacket } from './quality-evidence-packing.ts';
import { PACKET_MAX_BYTES, PACKET_MAX_LINES } from '../policy/review-input-budget.ts';

const obligation = {
	obligationId: 'obligation-1',
	criterionId: 'AC-01',
	caseId: 'AC-01.1',
	owner: { kind: 'slice', id: 'slice-one' },
	observableOutcome: 'The retry preserves the active review attempt.',
	setupAction: 'Create a review with one reserved attempt.',
	expectedResult: 'The same candidate is reused without a second dispatch.',
	layer: 'unit',
	requiredCapabilities: [],
	implementationPaths: ['review/critic-budget.ts'],
	testCases: [{ file: 'review/critic-budget.spec.mjs', caseKey: 'case-1' }],
	adapterBindingHash: 'a'.repeat(64),
	profileId: 'unit-profile',
};

function completion(outcome = 'passed') {
	return {
		invocation: { status: 'completed' },
		receipt: {
			status: 'passed',
			dischargedObligationIds: ['obligation-1'],
		},
		report: {
			cases: [{
				file: 'review/critic-budget.spec.mjs',
				caseKey: 'case-1',
				obligationIds: ['obligation-1'],
				outcome,
				exercisedCapabilities: [],
				attempts: [{ index: 0, outcome, durationMs: 1 }],
			}],
		},
		observations: { before: null, after: null, signal: null, durationMs: 1 },
	};
}

const policy = {
	retrieval: { maxPacketBytes: 24_576, maxPacketLines: 1_000 },
};
const productionPolicy = {
	retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES },
};

function writeCitedTree(root, spec) {
	fs.mkdirSync(path.join(root, 'review'));
	fs.writeFileSync(path.join(root, 'review/critic-budget.spec.mjs'), spec);
	fs.writeFileSync(path.join(root, 'review/critic-budget.ts'), 'export const budget = 1;\n');
}

const citedSpec = `import assert from 'node:assert/strict';
test('shows the month @case AC-01.1', () => { assert.equal(1, 1); });
test('unrelated sentinel @case AC-09.9', () => { assert.equal(2, 2); });
`;

test('checkpoint packet includes obligated test excerpts and the implementation source once', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-excerpt-'));
	try {
		writeCitedTree(root, citedSpec);
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: [obligation],
			receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }],
			policy,
		});
		assert.equal(packet.status, 'complete', packet.reason ?? '');
		assert.equal(packet.files.length, 2);
		assert.equal(packet.lineCount, packet.files.reduce((sum, file) => sum + file.content.split('\n').length, 1));
		const packedSpec = packet.files.find((file) => file.path.endsWith('.spec.mjs'));
		assert.match(packedSpec.content, /@case AC-01\.1/);
		assert.equal(packedSpec.content.includes('unrelated sentinel'), false);
		assert.equal(packet.files.find((file) => file.path.endsWith('.ts')).content, 'export const budget = 1;\n');
		assert.match(packet.text, /"caseKey":"case-1"/);
		assert.match(packet.text, /"outcome":"passed"/);
		assert.match(packet.text, /"exercisedCapabilities":\[\]/);
		assert.match(packet.text, /"sources":\{"review\/critic-budget.spec.mjs":"/);
		assert.match(packet.text, /"implementationPaths":\["review\/critic-budget.ts"\]/);
		assert.match(packet.text, /"receiptHash":"b{64}"/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('checkpoint packet includes each shared source file once regardless of obligation count', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-shared-'));
	try {
		writeCitedTree(root, citedSpec);
		const many = Array.from({ length: 12 }, (_, index) => ({
			...obligation,
			obligationId: `obligation-${index}`,
			testCases: [{ file: 'review/critic-budget.spec.mjs', caseKey: `case-${index}` }],
		}));
		const base = completion();
		const completionFor = {
			...base,
			receipt: { ...base.receipt, dischargedObligationIds: many.map((item) => item.obligationId) },
			report: {
				cases: many.map((item, index) => ({
					...base.report.cases[0],
					caseKey: `case-${index}`,
					obligationIds: [item.obligationId],
				})),
			},
		};
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: many,
			receipts: [{ receiptHash: 'b'.repeat(64), completion: completionFor }],
			policy,
		});
		assert.equal(packet.status, 'complete', packet.reason ?? '');
		assert.equal(packet.text.split('"sources"').length, 2);
		assert.ok(packet.byteCount <= policy.retrieval.maxPacketBytes);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('checkpoint packet excerpts a cited test from a file larger than the packet ceiling', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-large-'));
	try {
		fs.mkdirSync(path.join(root, 'review'));
		const spec = `${'// pad the mature suite\n'.repeat(4000)}${citedSpec}`;
		assert.ok(Buffer.byteLength(spec, 'utf8') > policy.retrieval.maxPacketBytes);
		fs.writeFileSync(path.join(root, 'review/critic-budget.spec.mjs'), spec);
		const sameFile = {
			...obligation,
			implementationPaths: ['review/critic-budget.spec.mjs'],
		};
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: [sameFile],
			receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }],
			policy,
		});
		assert.equal(packet.status, 'complete', packet.reason ?? '');
		assert.ok(packet.byteCount <= policy.retrieval.maxPacketBytes);
		assert.match(packet.files[0].content, /@case AC-01\.1/);
		assert.equal(packet.files[0].content.includes('pad the mature suite'), false);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('checkpoint packet names a cited case that has no excerpt', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-missing-'));
	try {
		fs.mkdirSync(path.join(root, 'review'));
		fs.writeFileSync(path.join(root, 'review/critic-budget.spec.mjs'), 'test("other @case AC-02.1", () => {});\n');
		fs.writeFileSync(path.join(root, 'review/critic-budget.ts'), 'export const budget = 1;\n');
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: [obligation],
			receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }],
			policy,
		});
		assert.equal(packet.status, 'insufficient_evidence');
		assert.match(packet.reason, /Obligated case AC-01\.1 has no excerpt in review\/critic-budget\.spec\.mjs/);
		assert.equal(packet.reason.includes('unavailable'), false);
		assert.equal(packet.text, '');
		assert.deepEqual(packet.files, []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('checkpoint packet rejects source paths traversing a symlinked parent directory', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-path-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, 'candidate'));
	fs.mkdirSync(path.join(root, 'outside'));
	fs.writeFileSync(path.join(root, 'outside/critic-budget.ts'), 'outside source');
	fs.writeFileSync(path.join(root, 'outside/critic-budget.spec.mjs'), 'outside test');
	fs.symlinkSync(path.join(root, 'outside'), path.join(root, 'candidate/review'));
	const packet = packQualityEvidencePacket({
		worktreeDir: path.join(root, 'candidate'), obligations: [obligation],
		receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }], policy,
	});
	assert.equal(packet.status, 'insufficient_evidence');
	assert.equal(packet.text, '');
	assert.deepEqual(packet.files, []);
});

function packetObligations(caseIds, implPath, casePath) {
	return caseIds.map((caseId, index) => ({
		...obligation,
		obligationId: `obligation-${index + 1}`,
		caseId,
		implementationPaths: Array.isArray(implPath) ? implPath : [implPath],
		testCases: [{ file: casePath, caseKey: `case-${index + 1}` }],
	}));
}

function packetReceipt(caseIds, casePath) {
	const base = completion();
	return {
		receiptHash: 'b'.repeat(64),
		completion: {
			...base,
			receipt: {
				...base.receipt,
				dischargedObligationIds: caseIds.map((_caseId, index) => `obligation-${index + 1}`),
			},
			report: {
				cases: caseIds.map((_caseId, index) => ({
					...base.report.cases[0],
					file: casePath,
					caseKey: `case-${index + 1}`,
					obligationIds: [`obligation-${index + 1}`],
				})),
			},
		},
	};
}

function writePacketTree(root, files) {
	for (const [filePath, content] of Object.entries(files)) {
		const absolute = path.join(root, filePath);
		fs.mkdirSync(path.dirname(absolute), { recursive: true });
		fs.writeFileSync(absolute, content);
	}
}

function packTree(files, caseIds, implPath, casePath, packetPolicy = policy) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-reserve-'));
	writePacketTree(root, files);
	const packet = packQualityEvidencePacket({
		worktreeDir: root,
		obligations: packetObligations(caseIds, implPath, casePath),
		receipts: [packetReceipt(caseIds, casePath)],
		policy: packetPolicy,
	});
	fs.rmSync(root, { recursive: true, force: true });
	return packet;
}

function twoCaseSource(pad) {
	return [
		"test('first @case AC-07.1', () => {",
		`const setup = 'setup-padding${'a'.repeat(pad)}';`,
		'expect(1).toBe(1);',
		'});',
		"test('second @case AC-07.2', () => {",
		'expect(2).toBe(2);',
		'});',
		'',
	].join('\n');
}

function untrimmedBytes(source) {
	return Buffer.byteLength(excerptObligatedCases({
		filePath: 'review/page.spec.mjs', source, caseIds: ['AC-07.1', 'AC-07.2'], maxBytes: 1_000_000,
	}).text, 'utf8');
}

test('@ac AC-01 @case AC-01.1 a reserved implementation file leaves both case assertions ahead of setup lines', () => {
	const emptyPad = untrimmedBytes(twoCaseSource(0));
	const source = twoCaseSource(4388 - emptyPad);
	assert.equal(untrimmedBytes(source), 4388);
	const impl = 'a'.repeat(22265);
	const packet = packTree({
		'review/page.tsx': impl,
		'review/page.spec.mjs': source,
	}, ['AC-07.1', 'AC-07.2'], 'review/page.tsx', 'review/page.spec.mjs');
	assert.equal(packet.status, 'complete', packet.reason ?? '');
	assert.ok(packet.byteCount <= 24576);
	assert.equal(packet.files.find((file) => file.path === 'review/page.tsx').content, impl);
	const excerpt = packet.files.find((file) => file.path === 'review/page.spec.mjs').content;
	assert.ok(Buffer.byteLength(excerpt, 'utf8') < 2311);
	assert.match(excerpt, /@case AC-07\.1/);
	assert.match(excerpt, /@case AC-07\.2/);
	assert.match(excerpt, /expect\(1\)\.toBe\(1\)/);
	assert.match(excerpt, /expect\(2\)\.toBe\(2\)/);
	assert.equal(excerpt.includes('setup-padding'), false);
});

test('@ac AC-01 @case AC-01.2 a case excerpt keeps its setup line when both counters have room', () => {
	const source = "test('keeps @case AC-01.2', () => {\nconst setup = 'keep-setup';\nexpect(1).toBe(1);\n});\n";
	const packet = packTree({
		'review/page.tsx': 'export const n = 1;\n',
		'review/page.spec.mjs': source,
	}, ['AC-01.2'], 'review/page.tsx', 'review/page.spec.mjs');
	assert.equal(packet.status, 'complete', packet.reason ?? '');
	assert.match(packet.files.find((file) => file.path.endsWith('.spec.mjs')).content, /const setup = 'keep-setup';/);
});

test('@ac AC-02 @case AC-02.1 an implementation file larger than the packet names the full ceiling', () => {
	const packet = packTree({
		'review/page.tsx': 'a'.repeat(24577),
		'review/page.spec.mjs': citedSpec,
	}, ['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs');
	assert.equal(packet.status, 'insufficient_evidence');
	assert.equal(packet.text, '');
	assert.deepEqual(packet.files, []);
	assert.equal(packet.reason, 'Implementation source exceeds the packet: review/page.tsx is 24577 bytes and 24576 bytes remain');
	assert.equal(packet.reason.includes('unavailable'), false);
});

test('@ac AC-02 @case AC-02.2 the first implementation file that does not fit stops the reservation', () => {
	const packet = packTree({
		'review/a.ts': 'a'.repeat(20000),
		'review/b.ts': 'b'.repeat(10000),
		'review/z.ts': 'z'.repeat(1000),
		'review/page.spec.mjs': citedSpec,
	}, ['AC-01.1'], ['review/a.ts', 'review/b.ts', 'review/z.ts'], 'review/page.spec.mjs');
	assert.equal(packet.reason, 'Implementation source exceeds the packet: review/b.ts is 10000 bytes and 4576 bytes remain');
	assert.equal(packet.text, '');
	assert.deepEqual(packet.files, []);
});

test('@ac AC-03 a missing implementation file stays unavailable', () => {
	const packet = packTree({
		'review/page.spec.mjs': citedSpec,
	}, ['AC-01.1'], 'review/missing.ts', 'review/page.spec.mjs');
	assert.equal(packet.status, 'insufficient_evidence');
	assert.equal(packet.reason, 'Case source is unavailable: review/missing.ts');
});

test('an escaped implementation path stays unavailable', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-escape-'));
	try {
		writePacketTree(root, { 'review/page.spec.mjs': citedSpec });
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: packetObligations(['AC-01.1'], '../outside.ts', 'review/page.spec.mjs'),
			receipts: [packetReceipt(['AC-01.1'], 'review/page.spec.mjs')],
			policy,
		});
		assert.equal(packet.status, 'insufficient_evidence');
		assert.equal(packet.reason, 'Case source is unavailable: ../outside.ts');
		assert.equal(packet.text, '');
		assert.deepEqual(packet.files, []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('an oversized file behind a symlinked parent stays unavailable', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-packet-link-'));
	try {
		const outside = path.join(root, 'outside');
		const candidate = path.join(root, 'candidate');
		fs.mkdirSync(outside);
		fs.mkdirSync(candidate);
		fs.writeFileSync(path.join(outside, 'page.tsx'), 'a'.repeat(24577));
		fs.symlinkSync(outside, path.join(candidate, 'review'));
		const packet = packQualityEvidencePacket({
			worktreeDir: candidate,
			obligations: packetObligations(['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs'),
			receipts: [packetReceipt(['AC-01.1'], 'review/page.spec.mjs')],
			policy,
		});
		assert.equal(packet.status, 'insufficient_evidence');
		assert.equal(packet.reason, 'Case source is unavailable: review/page.tsx');
		assert.equal(packet.text, '');
		assert.deepEqual(packet.files, []);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('@ac AC-04 @case AC-04.1 title and assertion lines longer than the source remainder fail closed', () => {
	const source = `test('long @case AC-01.1', () => {\nexpect(1).toBe('${'a'.repeat(PACKET_MAX_BYTES)}');\n});\n`;
	const packet = packTree({
		'review/page.tsx': 'a'.repeat(24500),
		'review/page.spec.mjs': source,
	}, ['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs');
	assert.equal(packet.status, 'insufficient_evidence');
	assert.deepEqual(packet.files, []);
	assert.equal(packet.reason, reservedRemainder('a'.repeat(24500), 24576));
	assert.equal(packet.reason.includes('Obligated assertions exceed the packet remainder'), false);
	assert.equal(packet.reason.includes('unavailable'), false);
});

function reservedRemainder(implContent, maxBytes) {
	const obligations = packetObligations(['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs');
	const normalized = checkpointReceiptRecords([packetReceipt(['AC-01.1'], 'review/page.spec.mjs')]);
	const used = compactedEvidenceBytes(
		[{ path: 'review/page.tsx', content: implContent }],
		obligations,
		['review/page.tsx'],
		normalized,
	);
	const unused = maxBytes - used;
	return `Reserved files leave ${unused} serialized bytes, short of the obligated assertions for AC-01.1 in review/page.spec.mjs. Reserved files: review/page.tsx ${Buffer.byteLength(implContent)} bytes.`;
}

test('@ac AC-04 @case AC-04.2 assertions that fit the source remainder still fail when the serialized packet does not', () => {
	const implSize = 22265;
	const impl = 'a'.repeat(implSize);
	const obligations = packetObligations(['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs');
	const normalized = checkpointReceiptRecords([packetReceipt(['AC-01.1'], 'review/page.spec.mjs')]);
	const unused = 24576 - compactedEvidenceBytes(
		[{ path: 'review/page.tsx', content: impl }], obligations, ['review/page.tsx'], normalized,
	);
	const prefix = "test('wide @case AC-01.1', () => {\n";
	const marker = 'expect(1).toBe(1);';
	const bare = excerptObligatedCases({
		filePath: 'review/page.spec.mjs', source: `${prefix}${marker}\n});\n`,
		caseIds: ['AC-01.1'], maxBytes: 1_000_000,
	}).text;
	const pad = 2311 - Buffer.byteLength(bare, 'utf8');
	assert.ok(pad > 0);
	const source = `${prefix}${marker}${'a'.repeat(pad)}\n});\n`;
	const excerpt = excerptObligatedCases({
		filePath: 'review/page.spec.mjs', source, caseIds: ['AC-01.1'], maxBytes: 1_000_000,
	}).text;
	assert.ok(Buffer.byteLength(excerpt, 'utf8') <= 2311);
	assert.ok(Buffer.byteLength(excerpt, 'utf8') > unused);
	const packet = packTree({
		'review/page.tsx': impl,
		'review/page.spec.mjs': source,
	}, ['AC-01.1'], 'review/page.tsx', 'review/page.spec.mjs');
	assert.equal(packet.status, 'insufficient_evidence');
	assert.deepEqual(packet.files, []);
	assert.equal(packet.reason, reservedRemainder(impl, 24576));
	assert.equal(packet.reason.includes('Obligated assertions exceed the packet remainder'), false);
});

function newlineCount(filePath) {
	const data = fs.readFileSync(filePath);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	return { lines, bytes: data.length };
}

test('@ac AC-05 the packer and the excerpt helper stay inside the navigability budget', () => {
	for (const name of [
		'review/quality-evidence-packing.ts',
		'review/quality-evidence-packing.spec.mjs',
		'review/obligation-case-excerpt.ts',
	]) {
		const measured = newlineCount(name);
		assert.ok(measured.lines <= 500 && measured.bytes <= 20480, `${name} ${measured.lines} lines ${measured.bytes} bytes`);
	}
	const primitives = fs.readFileSync('policy/contracts/quality-primitives.ts', 'utf8');
	assert.match(primitives, /maxPacketBytes:\s*z\.literal\((24_576|PACKET_MAX_BYTES)\)/);
});

test('checkpoint packet rejects missing, failed, or non-discharging receipt evidence', () => {
	for (const receipt of [
		{ receiptHash: 'b'.repeat(64), completion: null },
		{ receiptHash: 'b'.repeat(64), completion: completion('failed') },
		{
			receiptHash: 'b'.repeat(64),
			completion: {
				...completion(),
				receipt: { status: 'passed', dischargedObligationIds: [] },
			},
		},
	]) {
		const packet = packQualityEvidencePacket({
			worktreeDir: process.cwd(),
			obligations: [obligation],
			receipts: [receipt],
			policy,
		});
		assert.equal(packet.status, 'insufficient_evidence');
		assert.equal(packet.files.length, 0);
	}
});
