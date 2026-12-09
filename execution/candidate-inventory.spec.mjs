import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { captureCandidateInventory } from './candidate-inventory.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-inventory-test-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const git = (args, env = process.env) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, 'pkg/a.ts'), 'export const a = 1;\n');
	fs.writeFileSync(path.join(root, 'pkg/old.ts'), 'export const old = 1;\n');
	fs.writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	const candidate = () => {
		const index = path.join(root, '.git', 'test-private-index');
		const env = { ...process.env, GIT_INDEX_FILE: index };
		try {
			git(['read-tree', base], env);
			git(['add', '-A', '--', '.'], env);
			return git(['write-tree'], env);
		} finally {
			fs.rmSync(index, { force: true });
		}
	};
	return { root, git, base, candidate, file: (name) => path.join(root, name) };
}

test('@ac AC-01 @case AC-01.1 @case AC-01.2 inventory includes tracked and untracked paths without mutating the operator index', (t) => {
	const f = fixture(t);
	fs.writeFileSync(f.file('pkg/a.ts'), 'export const a = 2;\n');
	fs.writeFileSync(f.file('pkg/new.ts'), 'export const added = 1;\n');
	fs.writeFileSync(f.file('ignored.txt'), 'ignored\n');
	const tree = f.candidate();
	const before = fs.readFileSync(f.file('.git/index'));
	const result = captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: tree });
	assert.equal(result.candidateTreeSha, tree);
	assert.deepEqual(result.changedPaths, ['pkg/a.ts', 'pkg/new.ts']);
	assert.deepEqual(fs.readFileSync(f.file('.git/index')), before);
});

test('@ac AC-01 @case AC-01.4 conflicting staged and unstaged changes fail before inventory and preserve the index', (t) => {
	const f = fixture(t);
	fs.writeFileSync(f.file('pkg/a.ts'), 'export const a = 2;\n');
	f.git(['add', 'pkg/a.ts']);
	fs.writeFileSync(f.file('pkg/a.ts'), 'export const a = 3;\n');
	const tree = f.candidate();
	const before = fs.readFileSync(f.file('.git/index'));
	assert.throws(() => captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: tree }),
		(error) => error.reason === 'CANDIDATE_MISMATCH' && error.paths.includes('pkg/a.ts'));
	assert.deepEqual(fs.readFileSync(f.file('.git/index')), before);
});

test('@ac AC-01 @case AC-01.4 a staged deletion conflicting with an untracked replacement is rejected', (t) => {
	const f = fixture(t);
	f.git(['rm', '--cached', '--quiet', 'pkg/a.ts']);
	const tree = f.candidate();
	const before = fs.readFileSync(f.file('.git/index'));
	assert.throws(() => captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: tree }),
		(error) => error.reason === 'CANDIDATE_MISMATCH' && error.paths.includes('pkg/a.ts'));
	assert.deepEqual(fs.readFileSync(f.file('.git/index')), before);
});

test('inventory identifies both sides of renames and deletions', (t) => {
	const f = fixture(t);
	fs.renameSync(f.file('pkg/old.ts'), f.file('pkg/renamed.ts'));
	fs.rmSync(f.file('pkg/a.ts'));
	const result = captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: f.candidate() });
	assert.deepEqual(result.changedPaths, ['pkg/a.ts', 'pkg/old.ts', 'pkg/renamed.ts']);
});

test('inventory rejects missing and mismatched tree identities', (t) => {
	const f = fixture(t);
	assert.throws(() => captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: '' }),
		(error) => error.reason === 'CANDIDATE_IDENTITY_MISSING');
	fs.writeFileSync(f.file('pkg/a.ts'), 'changed\n');
	assert.throws(() => captureCandidateInventory({ worktreeDir: f.root, baseCommitSha: f.base, targetTreeSha: 'a'.repeat(40) }),
		(error) => error.reason === 'CANDIDATE_MISMATCH' && error.paths.includes('pkg/a.ts'));
});
