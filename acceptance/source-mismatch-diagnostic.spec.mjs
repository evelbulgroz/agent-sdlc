import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalJson } from '../policy/contracts/primitives.ts';
import { buildSourceMismatchDiagnostic } from './source-mismatch-diagnostic.ts';

const target = { file: 'pkg/expected.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1' };
const obligations = [{ ...target, obligationId: 'obligation-1', testCases: [{ file: target.file, caseKey: 'one' }] }];
const row = (file, name = '@ac AC-01 @case AC-01.1') => ({ file, name, outcome: 'passed', message: 'private' });
const build = (rows) => buildSourceMismatchDiagnostic(rows, [target], obligations);

test('@ac AC-02 @case AC-02.1 missing observed file has an explicit reason', () => {
	assert.deepEqual(build([row(undefined)]).mismatches[0].candidates[0].problems, ['FILE_MISSING']);
});

test('@ac AC-02 @case AC-02.2 unsafe file values are never exposed', () => {
	for (const file of ['/absolute', '../escape', 'pkg/new\nline', 'pkg/\u0085bad']) {
		const result = build([row(file)]);
		assert.equal(result.mismatches[0].candidates[0].file, undefined);
		assert.deepEqual(result.mismatches[0].candidates[0].problems, ['FILE_INVALID']);
		assert.ok(!JSON.stringify(result).includes(file));
	}
});

test('@ac AC-02 @case AC-02.3 simultaneous ambiguous tags and invalid file retain every reason', () => {
	const result = build([row('/bad', '@ac AC-01 @ac AC-02 @case AC-01.1 @case AC-01.2')]);
	assert.deepEqual(result.mismatches[0].candidates[0].problems,
		['CASE_AMBIGUOUS', 'CRITERION_AMBIGUOUS', 'FILE_INVALID']);
	assert.equal(build([row('else', '@ac AC-01')]).mismatches.length, 0);
});

test('@ac AC-06 @case AC-06.1 candidates are deduplicated and independent of report order', () => {
	const a = row('pkg/a.spec.ts'), b = row('pkg/b.spec.ts');
	assert.deepEqual(build([a, b, a]), build([b, a]));
	assert.equal(build([a, b, a]).mismatches[0].candidates.length, 2);
});

test('@ac AC-06 @case AC-06.2 count and byte cuts report omitted tuples and candidates', () => {
	const candidates = Array.from({ length: 10 }, (_, n) => row(`pkg/${n}.spec.ts`));
	const limited = build(candidates);
	assert.equal(limited.mismatches[0].candidates.length, 8);
	assert.equal(limited.mismatches[0].omittedCandidates, 2);
	const targets = Array.from({ length: 20 }, (_, n) => ({ ...target, file: `pkg/${String(n).padStart(2, '0')}-${'x'.repeat(500)}.ts` }));
	const requested = targets.map((item, n) => ({ ...item, obligationId: `obligation-${n}`, testCases: [{ file: item.file, caseKey: 'one' }] }));
	const bounded = buildSourceMismatchDiagnostic([row('pkg/else.ts')], targets.reverse(), requested);
	assert.ok(Buffer.byteLength(canonicalJson(bounded)) <= 4096);
	assert.equal(bounded.omittedMismatches + bounded.mismatches.length, 20);
	assert.equal(bounded.mismatches[0].file, requested[0].file);
});
