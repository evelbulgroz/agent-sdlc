import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashEvidenceBytes } from '../host/evidence-files.ts';
import { assertPinnedSnapshotFiles } from './pinned-check-snapshot.ts';
import { pinnedMountArguments } from './pinned-prerequisite-mounts.ts';

const manifest = [{ path: 'apps/app/src.ts', mode: 0o600, size: 1, hash: hashEvidenceBytes(Buffer.from('x')) }];
const signal = new AbortController().signal;

function snapshot(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-mountpoint-release-'));
	try {
		fs.mkdirSync(path.join(root, 'apps/app'), { recursive: true });
		fs.writeFileSync(path.join(root, 'apps/app/src.ts'), 'x', { mode: 0o600 });
		fs.mkdirSync(path.join(root, 'packages/lib'), { recursive: true });
		return fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

const listing = root => fs.readdirSync(root, { recursive: true }).sort();
const mounts = dependencyPaths => ({ viewDirectory: '/view', dependencyPaths, runtimePaths: [], writablePaths: [] });
const three = ['node_modules', 'apps/app/node_modules', 'packages/lib/dist'];

test('@ac AC-01 @case AC-01.7 release restores the snapshot listing', () => snapshot(root => {
	const before = listing(root);
	const { release } = pinnedMountArguments(mounts(three), root);
	assert.ok(three.every(entry => fs.statSync(path.join(root, entry)).isDirectory()));
	release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-01 @case AC-01.8 a pre-existing empty directory stays and its created child is removed', () => snapshot(root => {
	pinnedMountArguments(mounts(['packages/lib/dist']), root).release();
	assert.equal(fs.existsSync(path.join(root, 'packages/lib')), true);
	assert.equal(fs.existsSync(path.join(root, 'packages/lib/dist')), false);
}));

test('@ac AC-01 @case AC-01.3 calling release a second time is a no-op', () => snapshot(root => {
	const { release } = pinnedMountArguments(mounts(three), root);
	release();
	assert.doesNotThrow(release);
}));

test('@ac AC-01 @case AC-01.4 no mounts or no snapshot directory returns a no-op release', () => snapshot(root => {
	const before = listing(root);
	pinnedMountArguments(undefined, root).release();
	pinnedMountArguments(mounts(three)).release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-01 @case AC-01.5 two new segments are both removed', () => snapshot(root => {
	const before = listing(root);
	const { release } = pinnedMountArguments(mounts(['packages/new/dist']), root);
	assert.equal(fs.existsSync(path.join(root, 'packages/new/dist')), true);
	release();
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-01 @case AC-01.6 a non-directory mount point rolls back earlier mount points', () => snapshot(root => {
	fs.writeFileSync(path.join(root, 'packages/blocked'), 'file');
	const before = listing(root);
	assert.throws(() => pinnedMountArguments(mounts(['node_modules', 'packages/blocked']), root),
		{ code: 'TASK_EXECUTION_FAILED', metadata: { reason: 'PINNED_PREPARATION_FAILED', preparationReason: 'runtime-mount-unavailable' } });
	assert.deepEqual(listing(root), before);
}));

test('@ac AC-02 @case AC-02.1 a written mount point is kept and the rest are removed', () => snapshot(root => {
	const { release } = pinnedMountArguments(mounts(three), root);
	fs.writeFileSync(path.join(root, 'node_modules/junk'), 'x');
	assert.doesNotThrow(release);
	assert.equal(fs.existsSync(path.join(root, 'node_modules/junk')), true);
	assert.equal(fs.existsSync(path.join(root, 'apps/app/node_modules')), false);
	assert.equal(fs.existsSync(path.join(root, 'packages/lib/dist')), false);
	assert.throws(() => assertPinnedSnapshotFiles(root, manifest, signal), /candidate-source-or-preparation-changed/);
}));

test('@ac AC-02 @case AC-02.3 the observer accepts the released snapshot', () => snapshot(root => {
	// packages/lib is a pre-existing empty directory outside the manifest, so drop it before observing.
	fs.rmdirSync(path.join(root, 'packages/lib'));
	fs.rmdirSync(path.join(root, 'packages'));
	pinnedMountArguments(mounts(three), root).release();
	assert.doesNotThrow(() => assertPinnedSnapshotFiles(root, manifest, signal));
}));

test('@ac AC-05 @case AC-05.1 the routes guide states the release guarantee', () => {
	const text = fs.readFileSync(new URL('../host/implementation-routes.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
	assert.match(text, /mount points created for prepared mounts are removed after each execution/);
	assert.match(text, /pre-existing directories and non-empty mount-point directories are left in place/i);
});
