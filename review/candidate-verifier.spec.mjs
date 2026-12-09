import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executePreflightVerifier } from './verifier.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-candidate-verify-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (args, env = process.env) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, 'pkg/a.ts'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(root, '.gitignore'), 'result.json\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	fs.writeFileSync(path.join(root, 'pkg/a.ts'), 'export const a = 2;\n');
	fs.writeFileSync(path.join(root, 'pkg/new.ts'), 'export const b = 1;\n');
	const env = { ...process.env, GIT_INDEX_FILE: path.join(root, '.git', 'test-private-index') };
	git(['read-tree', base], env);
	git(['add', '-A'], env);
	const tree = git(['write-tree'], env);
	fs.rmSync(env.GIT_INDEX_FILE);
	return { root, base, tree };
}

function input(f, overrides = {}) {
	return {
		runId: '2026-11-01-candidate', worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: f.tree,
		targetPaths: ['pkg'], allowedPackages: ['pkg'], candidateWorkspace: [{ path: 'pkg', packageId: 'pkg' }],
		candidateCoverage: { mode: 'all' },
		verify: { argv: ['node', 'verify.mjs'], coverage: { mode: 'all' } }, execCli: () => '', ...overrides,
	};
}

test('@ac AC-01 @case AC-01.3 the verifier binds a real candidate tree and covered package', async (t) => {
	const f = fixture(t);
	const index = fs.readFileSync(path.join(f.root, '.git/index'));
	const result = await executePreflightVerifier(input(f));
	assert.equal(result.status, 'PASS');
	assert.equal(result.binding.targetTreeSha, f.tree);
	assert.equal(result.preflightResult.candidateTreeSha, f.tree);
	assert.deepEqual(result.preflightResult.validatedPackages, ['pkg']);
	assert.deepEqual(fs.readFileSync(path.join(f.root, '.git/index')), index);
});

test('@ac AC-03 @case AC-03.3 a verifier that changes the candidate cannot produce a pass', async (t) => {
	const f = fixture(t);
	const result = await executePreflightVerifier(input(f, { execCli: () => {
		fs.writeFileSync(path.join(f.root, 'pkg/a.ts'), 'changed after verification\n');
		return '';
	} }));
	assert.equal(result.status, 'FAIL');
	assert.equal(result.candidateVerification.reason, 'CANDIDATE_CHANGED');
});

test('@ac AC-02 @case AC-02.1 empty reported coverage cannot verify changed files', async (t) => {
	const f = fixture(t);
	const result = await executePreflightVerifier(input(f, {
		verify: { argv: ['node', 'verify.mjs'], resultPath: 'result.json', coverage: { mode: 'reported' } },
		candidateCoverage: { mode: 'reported' },
		execCli: () => {
			fs.writeFileSync(path.join(f.root, 'result.json'), JSON.stringify({
				status: 'OK', canonical: true, base: f.base, gitHeadSha: f.base, candidateTreeSha: f.tree, validatedPackages: [],
			}));
			return '';
		},
	}));
	assert.equal(result.status, 'FAIL');
	assert.equal(result.candidateVerification.reason, 'UNVERIFIED_PATH');
	assert.deepEqual(result.candidateVerification.unverifiedPaths, ['pkg/a.ts', 'pkg/new.ts']);
});

test('@ac AC-03 @case AC-03.1 @case AC-03.2 reported identity must match the candidate', async (t) => {
	const f = fixture(t);
	for (const [candidateTreeSha, reason] of [['c'.repeat(40), 'CANDIDATE_MISMATCH'], [undefined, 'CANDIDATE_IDENTITY_MISSING']]) {
		const result = await executePreflightVerifier(input(f, {
			verify: { argv: ['node', 'verify.mjs'], resultPath: 'result.json', coverage: { mode: 'reported' } },
			candidateCoverage: { mode: 'reported' },
			execCli: () => {
				fs.writeFileSync(path.join(f.root, 'result.json'), JSON.stringify({
					status: 'OK', canonical: true, base: f.base, gitHeadSha: f.base, candidateTreeSha, validatedPackages: ['pkg'],
				}));
				return '';
			},
		}));
		assert.equal(result.status, 'FAIL');
		assert.equal(result.candidateVerification.reason, reason);
		assert.equal(result.candidateVerification.candidateTreeSha, f.tree);
		assert.equal(result.binding, undefined);
	}
});

test('a mismatched candidate and missing workspace binding fail before verification', async (t) => {
	const f = fixture(t);
	let calls = 0;
	const execCli = () => { calls++; return ''; };
	const mismatch = await executePreflightVerifier(input(f, { targetTreeSha: 'c'.repeat(40), execCli }));
	assert.equal(mismatch.candidateVerification.reason, 'CANDIDATE_MISMATCH');
	const missing = await executePreflightVerifier(input(f, { candidateWorkspace: undefined, execCli }));
	assert.equal(missing.candidateVerification.reason, 'PACKAGE_COVERAGE_MISSING');
	assert.equal(calls, 0);
});
