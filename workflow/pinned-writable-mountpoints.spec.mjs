import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pinnedMountArguments } from './pinned-prerequisite-mounts.ts';

function snapshot(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-writable-mountpoint-'));
	try {
		fs.mkdirSync(path.join(root, 'apps/app'), { recursive: true });
		fs.writeFileSync(path.join(root, 'apps/app/src.ts'), 'x', { mode: 0o600 });
		return fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const listing = root => fs.readdirSync(root, { recursive: true }).sort();
const mounts = (dependencyPaths, writablePaths) => ({ viewDirectory: '/view', dependencyPaths, runtimePaths: [], writablePaths });

test('@ac AC-01 @case AC-01.1 a writable path gets a mount point and a tmpfs argument', () => snapshot(root => {
	const { args, release } = pinnedMountArguments(mounts([], ['apps/app/dist']), root);
	assert.equal(fs.statSync(path.join(root, 'apps/app/dist')).isDirectory(), true);
	assert.ok(args.includes('--tmpfs') && args.includes('/source/apps/app/dist'));
	release();
}));

test('@ac AC-01 @case AC-01.2 release restores the snapshot listing', () => snapshot(root => {
	const before = listing(root);
	pinnedMountArguments(mounts([], ['apps/app/dist']), root).release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-01 @case AC-01.3 absent parent and child are both removed, deepest first', () => snapshot(root => {
	const before = listing(root);
	const { release } = pinnedMountArguments(mounts([], ['scratch/cache']), root);
	assert.equal(fs.existsSync(path.join(root, 'scratch/cache')), true);
	release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-02 @case AC-02.1 a pre-existing empty directory is not removed', () => snapshot(root => {
	fs.mkdirSync(path.join(root, 'apps/app/dist'));
	pinnedMountArguments(mounts([], ['apps/app/dist']), root).release();
	assert.equal(fs.existsSync(path.join(root, 'apps/app/dist')), true);
}));

test('@ac AC-02 @case AC-02.2 a non-empty created directory stays and release does not throw', () => snapshot(root => {
	const { release } = pinnedMountArguments(mounts([], ['apps/app/dist']), root);
	fs.writeFileSync(path.join(root, 'apps/app/dist/out.js'), 'x');
	assert.doesNotThrow(release);
	assert.equal(fs.existsSync(path.join(root, 'apps/app/dist/out.js')), true);
}));

test('@ac AC-03 @case AC-03.1 a regular file at a writable path fails preparation', () => snapshot(root => {
	assert.throws(() => pinnedMountArguments(mounts(['node_modules'], ['apps/app/src.ts']), root),
		error => error.metadata?.preparationReason === 'runtime-mount-unavailable'
			&& error.metadata?.reason === 'PINNED_PREPARATION_FAILED');
}));

test('@ac AC-03 @case AC-03.2 an earlier dependency mount point is rolled back', () => snapshot(root => {
	const before = listing(root);
	assert.throws(() => pinnedMountArguments(mounts(['node_modules'], ['apps/app/src.ts']), root));
	assert.equal(fs.existsSync(path.join(root, 'node_modules')), false);
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-04 @case AC-04.1 one release removes dependency and writable mount points', () => snapshot(root => {
	const before = listing(root);
	pinnedMountArguments(mounts(['node_modules'], ['apps/app/dist']), root).release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-04 @case AC-04.2 a writable path inside a dependency path is recorded and released', () => snapshot(root => {
	const before = listing(root);
	const { args, release } = pinnedMountArguments(mounts(['node_modules'], ['node_modules/.vite']), root);
	assert.ok(args.indexOf('/source/node_modules/.vite') > args.indexOf('/source/node_modules'));
	release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-05 @case AC-05.1 the route documentation states the guarantee', () => {
	const text = fs.readFileSync(new URL('../host/implementation-routes.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
	assert.ok(text.includes('writable paths get a mount point in the snapshot that is removed after each execution'));
});
