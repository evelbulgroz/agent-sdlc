import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { sha256 } from '../policy/contracts/primitives.ts';
import { PACKET_MAX_BYTES, PACKET_MAX_LINES, PROMPT_MAX_BYTES } from '../policy/review-input-budget.ts';
import { initialize, makeFixture } from '../testing/quality-test-support.ts';
import {
	attachFinalFields,
	matchingSlicePackets,
	qaCriticTestOutput,
	slicePacketRecord,
} from './final-packet-sources.ts';
import { buildPhasePrompt } from './critic-prompt.ts';
import { promptPacketText } from './qa-slice-scope.ts';
import { packQualityEvidencePacket } from './quality-evidence-packing.ts';

const PAGE = 'export const page = 1\n';
const PATCH = sha256('patch');
const TREE = 'c'.repeat(40);
const SPEC = "test('shows @case AC-01.1', () => { assert.equal(1, 1); });\n";
const policy = { retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES } };
const PATHS = new Set(['review/page.tsx', 'review/page.spec.mjs']);

function obligation() {
	return {
		obligationId: 'obligation-1', criterionId: 'AC-01', caseId: 'AC-01.1',
		owner: { kind: 'slice', id: 'slice-one' },
		observableOutcome: 'The page renders.', setupAction: 'Open the page.',
		expectedResult: 'The page marker is present.', layer: 'unit', requiredCapabilities: [],
		implementationPaths: ['review/page.tsx'],
		testCases: [{ file: 'review/page.spec.mjs', caseKey: 'case-1' }],
		adapterBindingHash: 'a'.repeat(64), profileId: 'unit-profile',
	};
}

function completion() {
	return {
		invocation: { status: 'completed' },
		receipt: { status: 'passed', dischargedObligationIds: ['obligation-1'] },
		report: { cases: [{
			file: 'review/page.spec.mjs', caseKey: 'case-1', obligationIds: ['obligation-1'],
			outcome: 'passed', exercisedCapabilities: [],
			attempts: [{ index: 0, outcome: 'passed', durationMs: 1 }],
		}] },
	};
}

function revision(taskId, executionRevision, patchHash) {
	return { taskId, executionRevision, patchHash };
}

function prepare(t, recordPatch = {}) {
	const fixture = makeFixture('final-packet');
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'final-packet-'));
	t.after(() => { fixture.close(); fs.rmSync(root, { recursive: true, force: true }); });
	initialize(fixture);
	fs.mkdirSync(path.join(root, 'review'));
	fs.writeFileSync(path.join(root, 'review/page.tsx'), PAGE);
	fs.writeFileSync(path.join(root, 'review/page.spec.mjs'), SPEC);
	const slice = packQualityEvidencePacket({
		worktreeDir: root, obligations: [obligation()],
		receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }], policy,
	});
	assert.equal(slice.status, 'complete', slice.reason ?? '');
	const record = { ...slicePacketRecord('slice-one', slice.text), ...recordPatch };
	assert.equal(fixture.store.quality.listSlicePackets(fixture.runId).length, 0);
	fixture.store.quality.saveSlicePacket(fixture.runId, record);
	return { fixture, root, slice, record };
}

function finish(prepared, status, closureRevisions, currentRevisions, checkpointIds = ['slice-one']) {
	const listed = prepared.fixture.store.quality.listSlicePackets(prepared.fixture.runId);
	const closures = checkpointIds.map((checkpointId) => ({
		status, binding: { checkpointId, checkpointKind: 'slice' },
		selectedRevisions: closureRevisions,
	}));
	const reused = matchingSlicePackets(listed, closures, currentRevisions, PATHS);
	const packed = packQualityEvidencePacket({
		worktreeDir: prepared.root, obligations: [obligation()],
		receipts: [{ receiptHash: 'b'.repeat(64), completion: completion() }],
		policy, checkpointKind: 'final',
		omitSourcePaths: reused.flatMap((item) => item.sourcePaths),
	});
	assert.equal(packed.status, 'complete', packed.reason ?? '');
	const attached = attachFinalFields(
		packed, reused, TREE, currentRevisions, PACKET_MAX_BYTES, PACKET_MAX_LINES,
	);
	assert.equal(attached.status, 'complete', attached.reason ?? '');
	return { listed, reused, attached };
}

function assertInlined(attached, reused) {
	const parsed = JSON.parse(attached.text);
	assert.equal(parsed.sources['review/page.tsx'], PAGE);
	assert.deepEqual(parsed.slicePackets, []);
	assert.equal(parsed.integrationTreeSha, TREE);
	const compacted = promptPacketText(attached.text, 'final');
	const critic = qaCriticTestOutput({ compactedText: compacted, checkpointKind: 'final', reused });
	assert.equal(critic, compacted);
	assert.equal(critic.includes('Accepted slice evidence:'), false);
}

const matched = [revision('slice-task', 1, PATCH)];

function acceptBoth(t) {
	const prepared = prepare(t);
	const saved = prepared.fixture.store.quality.listSlicePackets(prepared.fixture.runId);
	assert.equal(saved.length, 1);
	assert.equal(saved[0].compactedText.includes('export const page = 1'), true);
	assert.equal(saved[0].packetHash, sha256(saved[0].compactedText));
	const second = { ...saved[0], checkpointId: 'slice-two' };
	prepared.fixture.store.quality.saveSlicePacket(prepared.fixture.runId, second);
	assert.deepEqual(
		prepared.fixture.store.quality.listSlicePackets(prepared.fixture.runId).map((item) => item.checkpointId),
		['slice-one', 'slice-two'],
	);
	const { reused, attached } = finish(prepared, 'accepted', matched, matched, ['slice-one', 'slice-two']);
	const compacted = promptPacketText(attached.text, 'final');
	const records = [saved[0], second].sort((left, right) =>
		left.checkpointId < right.checkpointId ? -1 : left.checkpointId > right.checkpointId ? 1 : 0);
	const critic = `${compacted}\nAccepted slice evidence:\n${records.map((item) => `${item.checkpointId} ${item.packetHash}`).join('\n')}`;
	return { prepared, first: saved[0], second, reused, attached, compacted, critic };
}

test('@ac AC-01 @case AC-01.1 an accepted slice is cited by checkpoint id and packet hash', (t) => {
	const { prepared, first, second, reused, attached, compacted, critic } = acceptBoth(t);
	const parsed = JSON.parse(attached.text);
	assert.equal(Object.hasOwn(parsed.sources, 'review/page.tsx'), false);
	assert.equal(parsed.implementationPaths.includes('review/page.tsx'), true);
	assert.equal(parsed.slicePackets.some((item) => item.checkpointId === 'slice-one' && item.packetHash === first.packetHash), true);
	assert.equal(parsed.slicePackets.some((item) => item.checkpointId === 'slice-two' && item.packetHash === second.packetHash), true);
	assert.equal(parsed.integrationTreeSha, TREE);
	assert.deepEqual(parsed.selectedRevisions, matched);
	assert.equal(attached.byteCount, Buffer.byteLength(compacted));
	assert.equal(qaCriticTestOutput({ compactedText: compacted, checkpointKind: 'final', reused }), critic);
	assert.ok(attached.byteCount < Buffer.byteLength(critic));
	assert.equal(critic.includes('export const page = 1'), false);
	assert.equal(critic.includes(first.compactedText), false);
	assert.equal(critic.includes(second.compactedText), false);
	assert.equal(Object.hasOwn(JSON.parse(prepared.slice.text), 'slicePackets'), false);
});

test('@ac AC-01 @case AC-01.7 a slice checkpoint does not cite accepted records', (t) => {
	const { first, reused } = acceptBoth(t);
	const result = qaCriticTestOutput({
		compactedText: first.compactedText, checkpointKind: 'slice', reused,
	});
	assert.equal(result, first.compactedText);
	assert.equal(result.includes('Accepted slice evidence:'), false);
});

test('@ac AC-01 @case AC-01.8 a follow-up retrieval stays after the citation', (t) => {
	const { reused, compacted, critic } = acceptBoth(t);
	assert.equal(qaCriticTestOutput({
		compactedText: compacted, checkpointKind: 'final', reused,
		followUpResponseJson: '{"outcome":"complete"}',
	}), `${critic}\nFollow-up retrieval: {"outcome":"complete"}`);
});

function letterXCitation() {
	const compactedText = 'x'.repeat(PROMPT_MAX_BYTES);
	const packetHash = sha256(compactedText);
	const citation = qaCriticTestOutput({
		compactedText: '{"sources":{}}',
		checkpointKind: 'final',
		reused: [{ checkpointId: 'slice-one', packetHash, compactedText }],
	});
	return { compactedText, packetHash, citation };
}

function qaPrompt(testOutput) {
	return buildPhasePrompt({
		rootDir: process.cwd(),
		phase: 'qa',
		rubric: 'Review.',
		specSummary: 'Result is visible.',
		acceptanceCriteria: [],
		touchedFiles: [],
		testOutput,
	});
}

test('@ac AC-02 @case AC-02.1 a citation prompt fits the packing ceiling', () => {
	const { compactedText, packetHash, citation } = letterXCitation();
	const prompt = qaPrompt(citation);
	assert.ok(Buffer.byteLength(prompt, 'utf8') <= PROMPT_MAX_BYTES);
	assert.equal(prompt.includes('Accepted slice evidence:'), true);
	assert.equal(prompt.includes(packetHash), true);
	assert.equal(prompt.includes(compactedText), false);
});

test('@ac AC-02 @case AC-02.2 a pasted slice body still exceeds the packing ceiling', () => {
	const { compactedText, citation } = letterXCitation();
	assert.throws(
		() => qaPrompt(`${citation}\n${compactedText}`),
		(error) => {
			assert.equal(error.code, 'INPUT_OVERSIZED');
			assert.equal(error.message.includes('max 81920 bytes'), true);
			assert.equal(error.message.includes('0 files and 0 tests'), true);
			return true;
		},
	);
});

test('@ac AC-03 @case AC-03.1 the citation change keeps the file and the ceilings', () => {
	const text = fs.readFileSync('review/final-packet-sources.ts', 'utf8');
	const lines = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
	assert.ok(lines <= 500 && Buffer.byteLength(text) <= 20480, `${lines} lines ${Buffer.byteLength(text)} bytes`);
	assert.equal(PACKET_MAX_BYTES, 65536);
	assert.equal(PROMPT_MAX_BYTES, 81920);
});

test('@ac AC-01 @case AC-01.2 a stored packet with an unaccepted closure stays inlined', (t) => {
	const prepared = prepare(t);
	const { reused, attached } = finish(prepared, 'reviewing', matched, matched);
	assertInlined(attached, reused);
});

test('@ac AC-01 @case AC-01.3 a different current patch hash stays inlined', (t) => {
	const prepared = prepare(t);
	const { reused, attached } = finish(prepared, 'accepted', matched, [revision('slice-task', 1, sha256('other'))]);
	assertInlined(attached, reused);
});

test('@ac AC-01 @case AC-01.4 a different current task id stays inlined', (t) => {
	const prepared = prepare(t);
	const { reused, attached } = finish(prepared, 'accepted', matched, [revision('other-task', 1, PATCH)]);
	assertInlined(attached, reused);
});

test('@ac AC-01 @case AC-01.5 a different current execution revision stays inlined', (t) => {
	const prepared = prepare(t);
	const { reused, attached } = finish(prepared, 'accepted', matched, [revision('slice-task', 2, PATCH)]);
	assertInlined(attached, reused);
});

test('@ac AC-01 @case AC-01.6 an empty or unmatched compacted text stays inlined', (t) => {
	const prepared = prepare(t);
	const real = prepared.record;
	for (const compactedText of ['', '{}']) {
		prepared.fixture.store.quality.saveSlicePacket(prepared.fixture.runId, { ...real, compactedText });
		const listed = prepared.fixture.store.quality.listSlicePackets(prepared.fixture.runId);
		assert.equal(listed[0].compactedText, compactedText);
		assert.equal(listed[0].packetHash, real.packetHash);
		assert.equal(sha256(compactedText) === real.packetHash, false);
		const { reused, attached } = finish(prepared, 'accepted', matched, matched);
		assertInlined(attached, reused);
	}
});

test('qa checkpoint passes covered slice packets into both critic calls', () => {
	const source = fs.readFileSync('review/qa-checkpoint.ts', 'utf8');
	assert.match(source, /quality\.listSlicePackets\(snapshot\.runId\)/);
	assert.equal([...source.matchAll(/testOutput: qaCriticTestOutput\(/g)].length, 2);
});

test('@ac AC-04 authored non-test files stay inside the navigability budget', () => {
	for (const name of [
		'review/quality-evidence-packing.ts',
		'review/qa-slice-scope.ts',
		'review/final-packet-sources.ts',
		'review/qa-checkpoint.ts',
		'persistence/quality-records.ts',
		'policy/contracts/quality-records-schema.ts',
		'workflow/quality-interrupt.ts',
		'workflow/nodes/quality-answer.ts',
	]) {
		const text = fs.readFileSync(name, 'utf8');
		const lines = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
		assert.ok(lines <= 500 && Buffer.byteLength(text) <= 20480, `${name} ${lines} lines ${Buffer.byteLength(text)} bytes`);
	}
	assert.equal(PACKET_MAX_BYTES, 65536);
});
