import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCandidateCoverage } from './candidate-coverage.ts';
import { runHostVerify } from './verify-runner.ts';

const tree = 'a'.repeat(40);
const base = {
	candidateTreeSha: tree,
	validatedPackages: ['pkg-a', 'pkg-b'],
	changedPaths: [{ path: 'pkg-a/src.ts', packageId: 'pkg-a' }],
	result: {},
};

test('@ac AC-01 @case AC-01.3 all coverage binds the measured tree and frozen package list', () => {
	assert.deepEqual(validateCandidateCoverage({ ...base, coverage: { mode: 'all' } }), {
		ok: true, candidateTreeSha: tree, validatedPackages: ['pkg-a', 'pkg-b'],
	});
});

test('@ac AC-02 @case AC-02.1 @case AC-02.2 empty reported coverage identifies the unverified candidate path', () => {
	const actual = validateCandidateCoverage({ ...base, coverage: { mode: 'reported' },
		result: { candidateTreeSha: tree, validatedPackages: [] } });
	assert.deepEqual(actual, { ok: false, reason: 'UNVERIFIED_PATH', candidateTreeSha: tree, unverifiedPaths: ['pkg-a/src.ts'] });
});

test('@ac AC-03 @case AC-03.1 @case AC-03.2 reported coverage rejects mismatched or absent tree identity', () => {
	for (const [candidateTreeSha, reason] of [['b'.repeat(40), 'CANDIDATE_MISMATCH'], [undefined, 'CANDIDATE_IDENTITY_MISSING']]) {
		const actual = validateCandidateCoverage({ ...base, coverage: { mode: 'reported' }, result: { candidateTreeSha, validatedPackages: ['pkg-a'] } });
		assert.equal(actual.ok, false);
		assert.equal(actual.reason, reason);
	}
});

test('changed candidates require declared coverage and reject unknown or duplicate package identities', () => {
	assert.equal(validateCandidateCoverage({ ...base, coverage: undefined }).reason, 'PACKAGE_COVERAGE_MISSING');
	for (const validatedPackages of [['unknown'], ['pkg-a', 'pkg-a'], null]) {
		const actual = validateCandidateCoverage({ ...base, coverage: { mode: 'reported' }, result: { candidateTreeSha: tree, validatedPackages } });
		assert.equal(actual.reason, 'PACKAGE_COVERAGE_MISSING');
	}
	assert.equal(validateCandidateCoverage({ ...base, changedPaths: [], coverage: undefined }).ok, true);
});

test('declaring coverage fails closed until candidate binding is enforced', async () => {
	let invoked = false;
	const result = await runHostVerify({ worktreeDir: '.', verify: { argv: ['node'], coverage: { mode: 'all' } },
		execCli: () => { invoked = true; return ''; } });
	assert.equal(result.ok, false);
	assert.equal(invoked, false);
});
