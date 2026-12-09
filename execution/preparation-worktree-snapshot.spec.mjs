import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { changedPreparationPaths, snapshotPreparationWorktree } from './preparation-worktree-snapshot.ts';

function fixture(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-preparation-snapshot-'));
	try {
		fs.mkdirSync(path.join(root, 'pkg/generated'), { recursive: true });
		fs.mkdirSync(path.join(root, 'ignored'));
		fs.writeFileSync(path.join(root, 'ignored/secret'), 'old');
		fs.writeFileSync(path.join(root, 'pkg/generated/output'), 'old output');
		fs.chmodSync(path.join(root, 'pkg/generated/output'), 0o644);
		fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test('@ac AC-02 @case AC-02.1 detects changes anywhere, including ignored files, except declared outputs', () => {
	fixture((root) => {
		const before = snapshotPreparationWorktree(root, ['pkg/generated']);
		fs.writeFileSync(path.join(root, 'ignored/secret'), 'new');
		fs.writeFileSync(path.join(root, 'pkg/generated/output'), 'new output');
		fs.mkdirSync(path.join(root, 'extra'));
		assert.deepEqual(changedPreparationPaths(before, snapshotPreparationWorktree(root, ['pkg/generated'])),
			['extra', 'ignored/secret']);
	});
});

test('@ac AC-02 @case AC-02.2 detects symlink replacement, hard links and permission changes', () => {
	fixture((root) => {
		const before = snapshotPreparationWorktree(root, []);
		fs.linkSync(path.join(root, 'ignored/secret'), path.join(root, 'hardlink'));
		fs.symlinkSync('ignored/secret', path.join(root, 'link'));
		fs.chmodSync(path.join(root, 'pkg/generated/output'), 0o600);
		assert.deepEqual(changedPreparationPaths(before, snapshotPreparationWorktree(root, [])),
			['hardlink', 'ignored/secret', 'link', 'pkg/generated/output']);
	});
});

test('@ac AC-02 @case AC-02.1 rejects unsafe exclusion paths instead of hiding entries', () => {
	fixture((root) => {
		for (const excluded of ['.', '../ignored', '/ignored', 'pkg/../ignored', 'pkg//generated']) {
			assert.throws(() => snapshotPreparationWorktree(root, [excluded]), /Invalid preparation output prefix/);
		}
		assert.deepEqual(changedPreparationPaths(snapshotPreparationWorktree(root, []), snapshotPreparationWorktree(root, [])), []);
	});
});

test('@ac AC-02 @case AC-02.1 rejects special files rather than blocking or ignoring them', () => {
	fixture((root) => {
		execFileSync('mkfifo', [path.join(root, 'ignored/fifo')]);
		assert.throws(() => snapshotPreparationWorktree(root, []), /Unsupported worktree entry/);
	});
});
