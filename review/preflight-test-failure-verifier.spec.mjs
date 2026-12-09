import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executePreflightVerifier } from './verifier.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-provenance-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (args, env = process.env) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, 'pkg/a.ts'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(root, '.gitignore'), 'result.json\ngenerated/\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	const tree = git(['rev-parse', 'HEAD^{tree}']);
	const argv = ['node', 'verify.mjs', base];
	const receipt = () => ({
		status: 'FAIL', canonical: false, exitCode: 1, base, gitHeadSha: base,
		integrationDiagnostics: { schemaVersion: '1', testFailure: {
			pass: false, paths: ['pkg/a.ts'], testFile: 'pkg/a.spec.ts', candidateTreeSha: tree, failedArgv: argv,
		} },
	});
	const write = (value = receipt()) => fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(value));
	const run = (execCli, resultPath = 'result.json') => executePreflightVerifier({
		runId: '2026-11-01-repair', worktreeDir: root, baseCommitSha: base, targetTreeSha: tree,
		targetPaths: ['pkg'], allowedPackages: ['pkg'], candidateWorkspace: [{ path: 'pkg', packageId: 'pkg' }],
		candidateCoverage: { mode: 'all' },
		verify: { argv: ['node', 'verify.mjs', '{baseSha}'], resultPath, coverage: { mode: 'all' } },
		execCli,
	});
	return { root, base, tree, argv, receipt, write, run };
}

function failed(status = 1, signal = null, code) {
	const error = Object.assign(new Error('test failed'), { status, signal, code, stderr: 'test failed in pkg/a.ts' });
	throw error;
}

test('@ac AC-01 @case AC-01.1 a fresh completed test failure binds actual command and candidate', async (t) => {
	const f = fixture(t);
	const result = await f.run(() => { f.write(); failed(); });
	assert.equal(result.status, 'FAIL');
	assert.deepEqual(result.boundTestFailure, f.receipt().integrationDiagnostics.testFailure);
});

test('@ac AC-01 @case AC-01.1 a first failure can create the receipt directory', async (t) => {
	const f = fixture(t);
	const result = await f.run(() => {
		fs.mkdirSync(path.join(f.root, 'generated'));
		fs.writeFileSync(path.join(f.root, 'generated/result.json'), JSON.stringify(f.receipt()));
		failed();
	}, 'generated/result.json');
	assert.equal(result.status, 'FAIL');
	assert.deepEqual(result.boundTestFailure, f.receipt().integrationDiagnostics.testFailure);
});

test('@ac AC-01 @case AC-01.2 a receipt directory symlink outside the worktree cannot bind', async (t) => {
	const f = fixture(t);
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-outside-'));
	t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
	fs.symlinkSync(outside, path.join(f.root, 'generated'));
	const result = await f.run(() => {
		fs.writeFileSync(path.join(outside, 'result.json'), JSON.stringify(f.receipt()));
		failed();
	}, 'generated/result.json');
	assert.equal(result.status, 'FAIL');
	assert.equal(result.boundTestFailure, undefined);
});

test('@ac AC-01 @case AC-01.2 stale, contradictory, signalled or mismatched failures do not bind', async (t) => {
	const f = fixture(t);
	for (const scenario of ['stale', 'signal', 'spawn', 'candidate', 'argv', 'contradictory', 'source-change']) {
		f.write();
		const result = await f.run(() => {
			const receipt = f.receipt();
			if (scenario === 'candidate') receipt.integrationDiagnostics.testFailure.candidateTreeSha = 'b'.repeat(40);
			if (scenario === 'argv') receipt.integrationDiagnostics.testFailure.failedArgv = ['other'];
			if (scenario === 'contradictory') receipt.status = 'OK';
			if (scenario !== 'stale') f.write(receipt);
			if (scenario === 'source-change') fs.writeFileSync(path.join(f.root, 'pkg/a.ts'), 'changed\n');
			failed(scenario === 'spawn' ? null : 1, scenario === 'signal' ? 'SIGTERM' : null,
				scenario === 'spawn' ? 'ENOENT' : undefined);
		});
		assert.equal(result.status, 'FAIL', scenario);
		assert.equal(result.boundTestFailure, undefined, scenario);
		if (scenario === 'source-change') fs.writeFileSync(path.join(f.root, 'pkg/a.ts'), 'export const a = 1;\n');
	}
});
