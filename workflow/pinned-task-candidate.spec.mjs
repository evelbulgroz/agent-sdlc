import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';

test('pinned task candidates allow exact text edits and reject unsupported immutable tree changes', t => {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-tree-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const git = (...argv) => execFileSync('git', argv, { cwd: rootDir, encoding: 'utf8' }).trim();
	git('init', '--quiet');
	const existing = 'src/existing.ts';
	const created = 'src/nested/created.ts';
	const write = (file, content) => {
		const target = path.join(rootDir, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
		git('add', '--', file);
	};
	write(existing, 'export const value = 0;\n');
	const parentTreeSha = git('write-tree');
	const options = {
		rootDir, secretPaths: [],
		approval: { allowedPackages: ['src'], allowedPathPrefixes: ['src'],
			implementationDataScope: { readablePaths: [existing, created] } },
		task: { taskId: 'task', parentTreeSha, targetPackage: 'src', pathPrefixes: ['src'],
			authoredPaths: [existing, created], implementation: { edits: [
				{ path: existing, mode: 'replace-text' }, { path: created, mode: 'create-text' },
			] } },
	};
	const validate = (candidateTree = git('write-tree'), overrides = {}) =>
		assertPinnedTaskCandidate({ ...options, candidateTree, ...overrides });
	const reason = expected => error => error.metadata?.reason === expected;
	validate(parentTreeSha);
	write(existing, 'export const value = 1;\n');
	write(created, 'export const text = true;\n');
	const valid = git('write-tree');
	validate(valid);
	assert.throws(() => validate(valid, { secretPaths: [created] }), reason('CANDIDATE_PATH_NOT_APPROVED'));
	assert.throws(() => validate(valid, { task: { ...options.task, parentTreeSha: null } }), reason('CANDIDATE_SCOPE_UNBOUND'));
	assert.throws(() => validate(valid, { gitCli: () => { throw new Error('Git unavailable'); } }), reason('CANDIDATE_TREE_UNREADABLE'));
	assert.throws(() => validate(git('rev-parse', `${valid}:${created}`)), reason('CANDIDATE_NOT_TREE'));
	const makeTree = input => execFileSync('git', ['mktree'], { cwd: rootDir, input, encoding: 'utf8' }).trim();
	const emptyTree = makeTree('');
	const extraDirectory = makeTree(`${git('ls-tree', valid)}\n040000 tree ${emptyTree}\tempty\n`);
	assert.throws(() => validate(extraDirectory), reason('CANDIDATE_CHANGE_NOT_DECLARED'));

	write('src/sibling.ts', 'export const unrelated = true;\n');
	assert.throws(() => validate(), reason('CANDIDATE_CHANGE_NOT_DECLARED'));
	git('read-tree', valid);
	git('update-index', '--chmod=+x', existing);
	assert.throws(() => validate(), reason('CANDIDATE_REPLACE_NOT_TEXT_OR_MODE_CHANGED'));
	git('read-tree', valid);
	git('update-index', '--force-remove', existing);
	assert.throws(() => validate(), reason('CANDIDATE_REPLACE_NOT_TEXT_OR_MODE_CHANGED'));
	git('read-tree', valid);
	write(created, Buffer.from([0]));
	assert.throws(() => validate(), reason('CANDIDATE_CREATE_NOT_TEXT'));
	fs.unlinkSync(path.join(rootDir, created));
	fs.symlinkSync('../existing.ts', path.join(rootDir, created));
	git('add', '--', created);
	assert.throws(() => validate(), reason('CANDIDATE_CREATE_NOT_TEXT'));
	assert.throws(() => validate(valid, { task: { ...options.task, parentTreeSha: valid } }), reason('CANDIDATE_CREATE_NOT_TEXT'));
});
