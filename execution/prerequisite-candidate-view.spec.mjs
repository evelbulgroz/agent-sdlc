import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { populatePrerequisiteCandidateView } from './prerequisite-candidate-view.ts';

function fixture(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-candidate-view-'));
	const view = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-candidate-view-copy-'));
	try {
		fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
		fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\nnode_modules/\n');
		fs.writeFileSync(path.join(root, 'pkg/source.mjs'), 'export default 1;');
		fs.writeFileSync(path.join(root, 'pkg/.env.production'), 'SECRET');
		const git = (args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
		git(['init', '--quiet']);
		git(['add', '-A']);
		git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
		fs.writeFileSync(path.join(root, 'pkg/untracked.mjs'), 'export default 2;');
		fs.mkdirSync(path.join(root, 'ignored'));
		fs.writeFileSync(path.join(root, 'ignored/secret'), 'SECRET');
		fs.mkdirSync(path.join(root, 'node_modules'));
		fs.writeFileSync(path.join(root, 'node_modules/dependency.mjs'), 'export default 3;');
		fs.writeFileSync(path.join(root, 'node_modules/.npmrc'), '_authToken=SECRET');
		fn(root, view);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(view, { recursive: true, force: true });
	}
}

test('@ac AC-01 @case AC-01.2 candidate view includes tracked, nonignored and explicitly declared dependencies without credentials', () => {
	fixture((root, view) => {
		populatePrerequisiteCandidateView({ worktreeDir: root, viewDir: view, dependencyPaths: ['node_modules'], secretPaths: ['pkg/untracked.mjs'] });
		assert.equal(fs.readFileSync(path.join(view, 'pkg/source.mjs'), 'utf8'), 'export default 1;');
		assert.equal(fs.readFileSync(path.join(view, 'node_modules/dependency.mjs'), 'utf8'), 'export default 3;');
		for (const entry of ['.git', 'ignored/secret', 'pkg/untracked.mjs', 'pkg/.env.production', 'node_modules/.npmrc']) {
			assert.equal(fs.existsSync(path.join(view, entry)), false, entry);
		}
	});
});

test('@ac AC-02 @case AC-02.2 refuses external dependency symlinks', () => {
	fixture((root, view) => {
		fs.symlinkSync('/etc/passwd', path.join(root, 'node_modules/external'));
		assert.throws(() => populatePrerequisiteCandidateView({
			worktreeDir: root, viewDir: view, dependencyPaths: ['node_modules'], secretPaths: [],
		}), /unsafe candidate symlink/i);
	});
});

test('@ac AC-02 @case AC-02.1 rejects unsafe and missing dependency paths', () => {
	fixture((root, view) => {
		for (const dependency of ['../outside', '/etc', 'missing', '.git']) {
			assert.throws(() => populatePrerequisiteCandidateView({
				worktreeDir: root, viewDir: view, dependencyPaths: [dependency], secretPaths: [],
			}));
		}
	});
});

test('@ac AC-02 @case AC-02.1 allows internal relative dependency symlinks without exposing undeclared files', () => {
	fixture((root, view) => {
		fs.symlinkSync('dependency.mjs', path.join(root, 'node_modules/alias.mjs'));
		populatePrerequisiteCandidateView({ worktreeDir: root, viewDir: view, dependencyPaths: ['node_modules'], secretPaths: [] });
		assert.equal(fs.readFileSync(path.join(view, 'node_modules/alias.mjs'), 'utf8'), 'export default 3;');
		assert.equal(fs.existsSync(path.join(view, 'ignored/secret')), false);
	});
});

test('@ac AC-02 @case AC-02.1 rejects Git submodule entries instead of copying ignored contents', () => {
	fixture((root, view) => {
		fs.mkdirSync(path.join(root, 'vendor'));
		fs.writeFileSync(path.join(root, 'vendor/private-data'), 'PRIVATE');
		const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
		execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${sha},vendor`], { cwd: root });
		assert.throws(() => populatePrerequisiteCandidateView({
			worktreeDir: root, viewDir: view, dependencyPaths: [], secretPaths: [],
		}), /unsupported candidate directory/i);
		assert.equal(fs.existsSync(path.join(view, 'vendor/private-data')), false);
	});
});
