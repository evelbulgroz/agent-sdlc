import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPinnedCandidateTools } from './pinned-candidate-tools.ts';

const existing = 'src/existing.ts';
const created = 'src/nested/created.ts';
const reference = 'src/reference.ts';
const reason = expected => error => error.metadata?.reason === expected;

function fixture(t) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-tools-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const git = (...argv) => execFileSync('git', argv, { cwd: rootDir, encoding: 'utf8' }).trim();
	git('init', '--quiet');
	fs.mkdirSync(path.join(rootDir, 'src'));
	fs.writeFileSync(path.join(rootDir, existing), '\u00e9Z\n');
	fs.writeFileSync(path.join(rootDir, reference), `// Authorization: Bearer ${'b'.repeat(24)}\n`);
	git('add', '--', existing, reference);
	git('update-index', '--chmod=+x', existing);
	const treeSha = git('write-tree');
	const initial = { sequence: 0, treeSha };
	const options = {
		rootDir, secretPaths: [],
		approval: { allowedPackages: ['src'], allowedPathPrefixes: ['src', 'other'],
			implementationDataScope: { readablePaths: ['other/notes.md', existing, created, reference] } },
		task: { taskId: 'task', parentTreeSha: treeSha, targetPackage: 'src', pathPrefixes: ['src'],
			authoredPaths: [existing, created], implementation: { edits: [
				{ path: existing, mode: 'replace-text' }, { path: created, mode: 'create-text' },
			] } },
	};
	return { rootDir, initial, git, options, call: createPinnedCandidateTools(options) };
}

test('pinned tools page only approved candidate text, not the checkout or partial secrets', t => {
	const { call, initial, rootDir, git } = fixture(t);
	const read = { method: 'read_file', path: existing, expectedRevision: initial, offset: 0, limitBytes: 2 };
	fs.writeFileSync(path.join(rootDir, existing), 'mutable checkout');
	assert.deepEqual(call(initial, read), {
		method: 'read_file', revision: initial, path: existing,
		blobSha: git('rev-parse', `${initial.treeSha}:${existing}`),
		content: '\u00e9', nextOffset: 2,
	});
	assert.equal(call(initial, { ...read, offset: 2 }).content, 'Z\n');
	assert.equal(call(initial, { ...read, path: created }).blobSha, null);
	assert.throws(() => call(initial, { ...read, path: reference }), { code: 'INVALID_CONTRACT' });
	assert.throws(() => call(initial, { ...read, path: 'other/notes.md' }), reason('PATH_NOT_APPROVED'));
	assert.throws(() => call(initial, { ...read, path: '../existing.ts' }), reason('INVALID_TOOL_REQUEST'));
	assert.throws(() => call(initial, { ...read, offset: 1 }), reason('INVALID_PAGE_OFFSET'));
	assert.throws(() => call(initial, { ...read, limitBytes: 1 }), reason('PAGE_TOO_SMALL_FOR_CHARACTER'));
	assert.throws(() => call(initial, { ...read, limitBytes: 65537 }), reason('INVALID_TOOL_REQUEST'));
	const list = { method: 'list_paths', expectedRevision: initial, offset: 0, limit: 2 };
	assert.deepEqual(call(initial, list).paths, [existing, created]);
	assert.equal(call(initial, list).nextOffset, 2);
	assert.deepEqual(call(initial, { ...list, offset: 3 }).paths, []);
	assert.throws(() => call(initial, { ...list, offset: 4 }), reason('INVALID_PAGE_OFFSET'));
	assert.throws(() => call(initial, null), reason('INVALID_TOOL_REQUEST'));
	assert.throws(() => call(initial, { method: 'run_check', checkId: 'unit', expectedRevision: initial }), reason('INVALID_TOOL_REQUEST'));
});

test('pinned edits preserve exact preimages and stage a new revision without updating the checkout or index', t => {
	const { call, initial, rootDir, git } = fixture(t);
	const create = { method: 'propose_edit', expectedRevision: initial, path: created, expectedBlob: null, content: '' };
	const result = call(initial, create);
	assert.equal(result.preimage, null);
	assert.equal(result.proposed.sequence, 1);
	assert.notEqual(result.proposed.treeSha, initial.treeSha);
	assert.equal(git('ls-tree', result.proposed.treeSha, '--', created).split(' ')[0], '100644');
	assert.equal(git('write-tree'), initial.treeSha);
	assert.equal(fs.existsSync(path.join(rootDir, created)), false);
	const read = { method: 'read_file', expectedRevision: result.proposed, path: created, offset: 0, limitBytes: 32 };
	assert.equal(call(result.proposed, read).content, '');
	assert.equal(call(result.proposed, read).blobSha, result.postimage);
	assert.throws(() => call(result.proposed, create), reason('STALE_CANDIDATE_REVISION'));
	assert.throws(() => call({ ...initial, sequence: 2 }, create), reason('STALE_CANDIDATE_REVISION'));
	assert.throws(() => call(result.proposed, { ...create, expectedRevision: result.proposed }), reason('STALE_FILE_PREIMAGE'));
	assert.throws(() => call(initial, { ...create, path: reference }), reason('EDIT_NOT_DECLARED'));
	assert.throws(() => call(initial, { ...create, content: '\0' }), reason('EDIT_NOT_BOUNDED_TEXT'));
	assert.throws(() => call(initial, { ...create, content: '\u00e9'.repeat(40_000) }), reason('EDIT_NOT_BOUNDED_TEXT'));
	assert.throws(() => call(initial, { ...create, content: `// Authorization: Bearer ${'b'.repeat(24)}` }), { code: 'INVALID_CONTRACT' });
	const originalBlob = git('rev-parse', `${initial.treeSha}:${existing}`);
	const replacement = call(result.proposed, {
		...create, expectedRevision: result.proposed, path: existing, expectedBlob: originalBlob, content: 'changed\r\n',
	});
	assert.equal(git('ls-tree', replacement.proposed.treeSha, '--', existing).split(' ')[0], '100755');
	assert.equal(call(replacement.proposed, { ...read, path: existing, expectedRevision: replacement.proposed }).content, 'changed\r\n');
	assert.equal(fs.readFileSync(path.join(rootDir, existing), 'utf8'), '\u00e9Z\n');
});

test('@ac AC-02 a pinned read_file page accepts 9000 bytes and rejects 65537', t => {
	const { call, initial } = fixture(t);
	const content = 'x'.repeat(9000);
	const createdPage = call(initial, {
		method: 'propose_edit', expectedRevision: initial, path: created, expectedBlob: null, content,
	});
	const page = call(createdPage.proposed, {
		method: 'read_file', expectedRevision: createdPage.proposed, path: created, offset: 0, limitBytes: 9000,
	});
	assert.equal(page.content, content);
	assert.equal(page.nextOffset, null);
	assert.throws(() => call(initial, {
		method: 'read_file', path: existing, expectedRevision: initial, offset: 0, limitBytes: 65537,
	}), reason('INVALID_TOOL_REQUEST'));
	assert.throws(() => call(initial, {
		method: 'read_file', path: existing, expectedRevision: initial, offset: 0, limitBytes: 1,
	}), reason('PAGE_TOO_SMALL_FOR_CHARACTER'));
});

test('a failed Git staging operation leaves the current revision intact and removes its private index', t => {
	const { initial, git, options } = fixture(t);
	let stagingIndex;
	const call = createPinnedCandidateTools({ ...options, gitCli(command, args, gitOptions) {
		if (args.includes('hash-object')) {
			stagingIndex = gitOptions.env.GIT_INDEX_FILE;
			assert.ok(fs.existsSync(stagingIndex));
			throw new Error('injected Git write failure');
		}
		return execFileSync(command, args, gitOptions);
	} });
	assert.throws(() => call(initial, {
		method: 'propose_edit', expectedRevision: initial, path: created, expectedBlob: null, content: 'not staged',
	}), /Could not stage or read the pinned candidate tree/);
	assert.ok(stagingIndex);
	assert.equal(fs.existsSync(path.dirname(stagingIndex)), false);
	assert.equal(git('write-tree'), initial.treeSha);
});
