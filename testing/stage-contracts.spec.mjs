import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { clampPreparationTimeout } from '../execution/host-command-environment.ts';
import { isAcceptedPrerequisiteTimeout } from '../execution/isolated-prerequisites.ts';
import { hashEvidenceBytes } from '../host/evidence-files.ts';
import { verifyPins, PINNED_FILE_MODIFIED } from '../host/command-evidence.ts';
import { sha256, validateEvidenceReportForRequest } from '../policy/contracts.ts';
import { checkFinalObligationEvidence } from '../workflow/final-obligation-evidence.ts';
import { candidateReceiptHashes } from '../workflow/pinned-preflight-source.ts';
import { SEAMS } from './stage-contracts-registry.mjs';

/** @ac AC-01 */
test('every emitted preparation timeout is one the isolated runner accepts', () => {
	const emitted = [
		['AC-01.1', clampPreparationTimeout(500.5)],
		['AC-01.2', clampPreparationTimeout(500.5, () => 846973.585)],
		['AC-01.4', clampPreparationTimeout(900000.7)],
		['AC-01.4b', clampPreparationTimeout(900000.7, () => 900000.7)],
	];
	for (const [label, value] of emitted) {
		assert.equal(isAcceptedPrerequisiteTimeout(value), true, `${label} emitted ${value}`);
	}
	// AC-01.3
	assert.equal(clampPreparationTimeout(500, () => 0.5), null);
	assert.equal(clampPreparationTimeout(0.4), null);
});

const obligation = (id, criterionId, caseId) => ({ obligationId: id, criterionId, caseId });
const criteria = ['AC-01: One. Given a. Then b. Cases: AC-01.1: a; AC-01.2: b.', 'AC-02: Two. Given c. Then d. Cases: AC-02.1: c.'];
const obligations = [obligation('o1', 'AC-01', 'AC-01.1'), obligation('o2', 'AC-01', 'AC-01.2'), obligation('o3', 'AC-02', 'AC-02.1')];
const receipts = { h1: { status: 'passed', dischargedObligationIds: ['o1', 'o2'] }, h2: { status: 'passed', dischargedObligationIds: ['o3'] } };
const binding = (over = {}) => ({ checkpointKind: 'slice', approvedSpecHash: 'spec', taskPlanHash: 'plan', ...over });
const runtimeWith = closures => ({ runtimeStore: { quality: { listClosures: () => closures } } });
const coverage = hashes => checkFinalObligationEvidence({
	acceptanceCriteria: criteria, obligations, receipts: hashes.map(hash => receipts[hash] ?? null),
});

/** @ac AC-03 */
test('final coverage is proven by the union of accepted slice receipts', () => {
	const closures = [
		{ status: 'accepted', binding: binding(), receiptHashes: ['h1'] },
		{ status: 'accepted', binding: binding(), receiptHashes: ['h2'] },
	];
	const last = closures[1];
	const union = candidateReceiptHashes(runtimeWith(closures), 'run', { closure: last });
	assert.deepEqual(coverage(union), []); // AC-03.1
	const failures = coverage(last.receiptHashes); // AC-03.2
	assert.ok(failures.length > 0);
	assert.ok(failures.every(failure => failure.code === 'OBLIGATION_NOT_DISCHARGED'));
});

test('slices that are not accepted or belong to another plan contribute no receipts', () => {
	const closures = [
		{ status: 'reviewing', binding: binding(), receiptHashes: ['h1'] },
		{ status: 'accepted', binding: binding({ taskPlanHash: 'other' }), receiptHashes: ['h1'] },
		{ status: 'accepted', binding: binding(), receiptHashes: ['h2'] },
	];
	const union = candidateReceiptHashes(runtimeWith(closures), 'run', { closure: closures[2] });
	assert.deepEqual(union, ['h2']); // AC-03.3
});

const hash = letter => letter.repeat(64);
const request = {
	schemaVersion: '1.0.0', operationId: 'op-one', profileId: 'unit', adapterBindingHash: hash('a'),
	artifactDirectory: '/run/artifacts/op-one',
	binding: { runId: '2027-01-01-run', approvedSpecHash: hash('b'), taskPlanHash: hash('d'), qualityPolicyHash: hash('9'),
		checkpointId: 'cp', checkpointKind: 'slice', ownerId: 'slice-one', candidateRevision: 0,
		baseCommitSha: 'b'.repeat(40), treeSha: 'c'.repeat(40), revisionSetHash: hash('e'), preparationHash: hash('f') },
	obligations: [{ obligationId: 'o1', criterionId: 'AC-01', caseId: 'AC-01.1', owner: { kind: 'task', id: 'task-one' },
		observableOutcome: 'The result is visible.', setupAction: 'Open the screen.', expectedResult: 'Displayed.',
		layer: 'unit', requiredCapabilities: [], implementationPaths: ['src/main.ts'],
		testCases: [{ file: 'src/main.spec.ts', caseKey: 'case-one' }], adapterBindingHash: hash('a'), profileId: 'unit' }],
};

/** @ac AC-04 */
test('evidence report failures name the operation', () => {
	const invocation = { exitCode: 0, operationId: 'op-one', requestHash: 'x', adapterBindingHash: request.adapterBindingHash };
	assert.throws(() => validateEvidenceReportForRequest('', request, invocation), /op-one/); // AC-04.1
	const report = { schemaVersion: '1.0.0', operationId: 'op-one', requestHash: sha256(request),
		adapterBindingHash: request.adapterBindingHash, profileId: 'unit', cases: [{ file: 'src/main.spec.ts', caseKey: 'case-one', obligationIds: ['o1'], exercisedCapabilities: [],
		outcome: 'passed', attempts: [{ index: 0, outcome: 'passed', durationMs: 1, artifactPaths: [] }] }], artifacts: [] };
	assert.throws(() => validateEvidenceReportForRequest(report, request, { ...invocation, operationId: 'op-two' }),
		/op-one.*op-two|op-two.*op-one/); // AC-04.2
});

/** @ac AC-05 */
test('pin verification accepts an unchanged file and denies a changed one', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-seam-'));
	try {
		fs.writeFileSync(path.join(root, 'tool.mjs'), 'one\n');
		const pin = { kind: 'file', path: 'tool.mjs', sha256: hashEvidenceBytes(Buffer.from('one\n')) };
		verifyPins(root, [pin]); // AC-05.1
		fs.writeFileSync(path.join(root, 'tool.mjs'), 'two\n');
		assert.throws(() => verifyPins(root, [pin]), new RegExp(PINNED_FILE_MODIFIED)); // AC-05.2
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** @ac AC-07 */
test('every registered seam names existing producer and consumer exports', async () => {
	for (const seam of SEAMS) {
		for (const side of [seam.producer, seam.consumer]) {
			const loaded = await import(new URL(side.module, import.meta.url));
			assert.ok(loaded[side.export] !== undefined, `${seam.name}: ${side.module} lacks ${side.export}`);
		}
	}
});
