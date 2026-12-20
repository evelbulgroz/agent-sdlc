import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyApiProposal } from './fixtures/pilot-api-proposal.mjs';

const first = 'src/first.txt';
const second = 'src/second.txt';
const readOnly = 'src/read-only.txt';
const digest = text => createHash('sha256').update(text).digest('hex');
const edit = (file, before = 'base\n') => ({ path: file, expectedFileHash: digest(before), content: `${file} updated\n` });

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-api-proposal-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const worktreeDir = path.join(root, 'checkout');
	const lease = { leaseFile: path.join(root, 'lease.sqlite'), attemptId: 'api-fixture' };
	const manifest = {
		readablePaths: [first, second, readOnly],
		planning: { authoredPaths: [first, second], allowedPathPrefixes: ['src'] },
	};
	fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
	for (const file of manifest.readablePaths) fs.writeFileSync(path.join(worktreeDir, file), 'base\n');
	return {
		apply: output => applyApiProposal({ worktreeDir, lease, manifest, output }),
		read: file => fs.readFileSync(path.join(worktreeDir, file), 'utf8'),
	};
}

test('applies only the structured response and seals its candidate revision', async t => {
	const f = fixture(t);
	const { proposal, fence } = await f.apply({ summary: 'Updated notes', edits: [edit(first), edit(second)] });
	assert.deepEqual(proposal, { summary: 'Updated notes' });
	assert.equal(fence.candidateRevision, 2);
	assert.equal(f.read(first), `${first} updated\n`);
	assert.equal(f.read(second), `${second} updated\n`);
	assert.equal(f.read(readOnly), 'base\n');
});

for (const [label, output, error] of [
	['null output', null, { name: 'ZodError' }],
	['empty batch', { summary: 'Done', edits: [] }, { name: 'ZodError' }],
	['malformed hash', { summary: 'Done', edits: [{ ...edit(first), expectedFileHash: 'no-hash' }] }, { name: 'ZodError' }],
	['read-only path', { summary: 'Done', edits: [edit(first), edit(readOnly)] }, /unapproved edits/],
	['duplicate path', { summary: 'Done', edits: [edit(first), edit(first)] }, /duplicate/],
	['stale second edit', { summary: 'Done', edits: [edit(first), edit(second, 'previous\n')] }, /stale/],
]) {
	test(`rejects ${label} without applying any proposed edits`, async t => {
		const f = fixture(t);
		await assert.rejects(f.apply(output), error);
		assert.equal(f.read(first), 'base\n');
		assert.equal(f.read(second), 'base\n');
		assert.equal(f.read(readOnly), 'base\n');
	});
}
