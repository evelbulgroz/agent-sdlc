import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { populatePrerequisiteCandidateView } from '../execution/prerequisite-candidate-view.ts';
import { assertPinnedLayerCurrent } from './pinned-manifest-guard.ts';
import { pinnedMountArguments } from './pinned-prerequisite-mounts.ts';

const config = {
	builds: [{ id: 'lib', targetPackages: ['packages/app'], packagePath: 'packages/lib', argv: ['node', '-v'], outputPathPrefixes: ['dist'] }],
	prerequisites: [{
		id: 'setup', targetPackages: ['packages/app'], packagePath: 'packages/app', argv: ['node', '--version'],
		outputPathPrefixes: ['generated'], requiredOutputs: ['generated/ok'], runtimePaths: ['/usr/bin'],
		dependencyPaths: ['node_modules'], writablePaths: ['node_modules/.vite'],
	}],
};

function repo(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-mounts-spec-'));
	const git = args => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
		'-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' }).toString().trim();
	try {
		git(['init', '--quiet']);
		for (const [file, text] of Object.entries({
			'package.json': '{"dependencies":{"a":"1"},"version":"1"}', 'pnpm-lock.yaml': 'a', 'packages/app/src.ts': 'x',
			'packages/lib/src.ts': 'x',
		})) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), text);
		}
		git(['add', '-A']);
		git(['commit', '--quiet', '-m', 'base']);
		const base = git(['rev-parse', 'HEAD^{tree}']);
		const candidate = (files) => {
			for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(root, file), text);
			git(['add', '-A']);
			git(['commit', '--quiet', '-m', 'candidate']);
			return git(['rev-parse', 'HEAD^{tree}']);
		};
		fn({ root, base, candidate });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const guard = (root, base, candidateTreeSha, config_ = config) => assertPinnedLayerCurrent({
	rootDir: root, config: config_, targetPackage: 'packages/app', baseTreeSha: base, candidateTreeSha,
});

test('@ac AC-01 @case AC-01.2 no prepared mounts leaves the sandbox arguments empty', () => {
	const { release, ...rest } = pinnedMountArguments(undefined);
	assert.deepEqual(rest, { args: [], pathDirectories: [] });
	assert.equal(typeof release, 'function');
});

test('@ac AC-01 @case AC-01.1 mounts bind dependencies read-only, runtime paths, bin PATH entries and tmpfs after the binds', () => {
	const { args, pathDirectories } = pinnedMountArguments({
		viewDirectory: '/view', dependencyPaths: ['node_modules'], runtimePaths: ['/usr/bin'], writablePaths: ['node_modules/.vite'],
	});
	assert.deepEqual(pathDirectories, ['/usr/bin']);
	assert.deepEqual(args.slice(0, 3), ['--ro-bind', '/view/node_modules', '/source/node_modules']);
	assert.ok(args.indexOf('--tmpfs') > args.indexOf('/source/node_modules'));
	assert.equal(args.at(-1), '/source/node_modules/.vite');
	assert.equal(args.at(-4), '--size');
});

test('@ac AC-02 @case AC-02.2 a dependency directory with .npmrc prepares without it and a missing one fails', () => {
	repo(({ root }) => {
		fs.mkdirSync(path.join(root, 'node_modules'));
		fs.writeFileSync(path.join(root, 'node_modules/dep.mjs'), 'x');
		fs.writeFileSync(path.join(root, 'node_modules/.npmrc'), 'token');
		const view = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-mounts-view-'));
		try {
			populatePrerequisiteCandidateView({ worktreeDir: root, viewDir: view, dependencyPaths: ['node_modules'], secretPaths: [], dependenciesOnly: true });
			assert.deepEqual(fs.readdirSync(path.join(view, 'node_modules')), ['dep.mjs']);
			assert.equal(fs.existsSync(path.join(view, 'package.json')), false);
			fs.symlinkSync('../packages/gone', path.join(root, 'node_modules/stale'));
			fs.symlinkSync('/etc/passwd', path.join(root, 'node_modules/external'));
			const dangling = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-mounts-view-'));
			try {
				assert.throws(() => populatePrerequisiteCandidateView({
					worktreeDir: root, viewDir: dangling, dependencyPaths: ['node_modules'], secretPaths: [], dependenciesOnly: true }), /unsafe/i);
				fs.rmSync(path.join(root, 'node_modules/external'));
				fs.rmSync(dangling, { recursive: true });
				fs.mkdirSync(dangling);
				populatePrerequisiteCandidateView({
					worktreeDir: root, viewDir: dangling, dependencyPaths: ['node_modules'], secretPaths: [], dependenciesOnly: true });
				assert.equal(fs.readlinkSync(path.join(dangling, 'node_modules/stale')), '../packages/gone');
			} finally { fs.rmSync(dangling, { recursive: true, force: true }); }
			const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-mounts-view-'));
			try {
				assert.throws(() => populatePrerequisiteCandidateView({
					worktreeDir: root, viewDir: empty, dependencyPaths: ['missing'], secretPaths: [], dependenciesOnly: true }));
			} finally { fs.rmSync(empty, { recursive: true, force: true }); }
		} finally { fs.rmSync(view, { recursive: true, force: true }); }
	});
});

test('@ac AC-04 @case AC-04.1 an unrelated source change passes the layer guard', () => {
	repo(({ root, base, candidate }) => guard(root, base, candidate({ 'packages/app/src.ts': 'y' })));
});

test('@ac AC-04 @case AC-04.2 a host without prerequisites skips the guard', () => {
	repo(({ root, base, candidate }) => guard(root, base, candidate({ 'pnpm-lock.yaml': 'b' }), { builds: config.builds }));
});

test('@ac AC-04 @case AC-04.1 lockfile and listed manifest field changes are denied, unlisted fields are not', () => {
	repo(({ root, base, candidate }) => {
		const tree = candidate({ 'package.json': '{"dependencies":{"a":"1"},"version":"2"}' });
		guard(root, base, tree);
		const lock = candidate({ 'pnpm-lock.yaml': 'b' });
		assert.throws(() => guard(root, base, lock), error => error.metadata.reason === 'PINNED_LAYER_STALE' && error.metadata.staleReason === 'lockfile-changed');
		const manifest = candidate({ 'package.json': '{"dependencies":{"a":"2"},"version":"2"}' });
		assert.throws(() => guard(root, base, manifest), error => error.metadata.staleReason === 'manifest-changed');
	});
});

test('@ac AC-04 @case AC-04.3 a change under a selected build package is denied', () => {
	repo(({ root, base, candidate }) => {
		const tree = candidate({ 'packages/lib/src.ts': 'y' });
		assert.throws(() => guard(root, base, tree), error => error.code === 'TASK_EXECUTION_FAILED' &&
			error.metadata.reason === 'PINNED_LAYER_STALE' && error.metadata.staleReason === 'build-package-changed');
	});
});
