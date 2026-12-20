import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256 } from '../policy/contracts/primitives.ts';
import { collectPilotPackageEvidence } from './pilot-package-evidence.ts';

const candidateDigest = 'b'.repeat(64);
const obligations = { schemaVersion: '1.0.0', obligations: [
	{ caseId: 'AC-01.1', task: 'first', file: 'pkg/first.test.ts' },
	{ caseId: 'AC-01.10', task: 'second', file: 'pkg/second.test.ts' },
].map(({ caseId, task, file }) => ({
	obligationId: `obligation-${task}`, criterionId: 'AC-01', caseId, ownerTaskId: task,
	layer: 'unit', profileId: 'package-unit', testFile: file, implementationPaths: ['pkg/index.ts'],
	caseKey: task, observableOutcome: 'Observable result', setupAction: 'Arrange the case', expectedResult: 'Check the outcome',
})) };
const planning = { obligationsHash: sha256(obligations), tasks: [
	{ taskId: 'first', authoredPaths: ['pkg/first.test.ts'] }, { taskId: 'second', authoredPaths: ['pkg/second.test.ts'] },
] };
const report = (file, title, status = 'passed') => JSON.stringify({
	success: true, numPassedTests: 1, numFailedTests: 0,
	testResults: [{ name: file, assertionResults: [{ title, status }] }],
});
const receipts = [
	{ taskId: 'first', candidateDigest, exitCode: 0, report: report('/work/pkg/first.test.ts', 'checks first @case AC-01.1') },
	{ taskId: 'second', candidateDigest, exitCode: 0, report: report('/work/pkg/second.test.ts', 'checks second @case AC-01.10') },
];
const input = { planning, obligations, candidateDigest, receipts };

test('binds successful full-package receipts and exact approved test cases to the final QA candidate', () => {
	assert.deepEqual(collectPilotPackageEvidence(input), {
		expectedCases: ['AC-01.1', 'AC-01.10'],
		packageEvidence: {
			candidateDigest, caseIds: ['AC-01.1', 'AC-01.10'],
			checks: [{ taskId: 'first', exitCode: 0, assertionsPassed: 1 }, { taskId: 'second', exitCode: 0, assertionsPassed: 1 }],
		},
	});
});

test('rejects a green report after a package failure, a different candidate, or missing/stale obligations', () => {
	const [first, second] = receipts;
	for (const change of [
		{ obligations: null },
		{ obligations: { ...obligations, obligations: obligations.obligations.slice(1) } },
		{ receipts: [] },
		{ receipts: [second, first] },
		{ receipts: [{ ...first, exitCode: 1 }, second] },
		{ receipts: [{ ...first, candidateDigest: 'a'.repeat(64) }, second] },
		{ receipts: [{ ...first, report: '' }, second] },
		{ receipts: [{ ...first, report: '{' }, second] },
	]) assert.throws(() => collectPilotPackageEvidence({ ...input, ...change }), /Pilot package evidence/);
});

test('ignores a case prefix, a skipped case and a case that passed in a lookalike path', () => {
	const [first, second] = receipts;
	for (const invalid of [
		report('/work/pkg/first.test.ts', 'checks first @case AC-01.10'),
		report('/work/another/pkg/first.test.ts', 'checks first @case AC-01.1'),
		report('/work/pkg/first.test.ts', 'checks first @case AC-01.1', 'skipped'),
	]) {
		assert.throws(() => collectPilotPackageEvidence({ ...input, receipts: [{ ...first, report: invalid }, second] }),
			/exact test file|test count does not match/);
	}
});
