import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';

test('named-check snapshots copy committed blob bytes but omit credentials and symlinks', t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-snapshot-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const repo = path.join(root, 'repo');
	const snapshot = path.join(root, 'view');
	fs.mkdirSync(repo);
	fs.mkdirSync(snapshot);
	const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
	git('init', '--quiet');
	for (const file of ['public.txt', '.npmrc', '.env.local', 'private.txt']) {
		fs.writeFileSync(path.join(repo, file), 'staged bytes\n');
		git('add', '--', file);
	}
	const tree = git('write-tree');
	fs.writeFileSync(path.join(repo, 'public.txt'), 'working copy bytes');
	const materialize = oid => writePinnedCheckSnapshot(repo, execFileSync, oid, snapshot, ['private.txt'], new AbortController().signal);
	materialize(tree);
	assert.deepEqual(fs.readdirSync(snapshot), ['public.txt']);
	assert.equal(fs.readFileSync(path.join(snapshot, 'public.txt'), 'utf8'), 'staged bytes\n');
	fs.symlinkSync('public.txt', path.join(repo, 'a-link'));
	git('add', '--', 'a-link');
	const linked = path.join(root, 'linked');
	fs.mkdirSync(linked);
	const linkedFiles = writePinnedCheckSnapshot(
		repo, execFileSync, git('write-tree'), linked, ['private.txt'], new AbortController().signal,
	);
	assert.deepEqual(linkedFiles.map(file => file.path), ['public.txt']);
	assert.deepEqual(fs.readdirSync(linked), ['public.txt']);
	assert.equal(fs.readFileSync(path.join(linked, 'public.txt'), 'utf8'), 'staged bytes\n');
	assert.equal(fs.lstatSync(path.join(linked, 'public.txt')).isSymbolicLink(), false);
	assert.equal(fs.existsSync(path.join(snapshot, 'a-link')), false);
});
