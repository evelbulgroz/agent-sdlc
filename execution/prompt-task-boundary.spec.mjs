import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { formatTaskBoundary, formatWorkingSetBlock, promptBlocks } from './minimal-prompt.ts';
import { scopeSpecSummaryForTask } from './task-scope.ts';

const IMPLEMENT = 'Implement the task in the worktree. Read, search, edit, and run the allowlisted pnpm command. Declare complete only when every file that must exist is on disk, every file that must be absent is absent, and the allowlisted command has passed.';

test('@ac AC-02 @case AC-02.1 the scoped summary keeps this task\'s paths and drops the narrative', () => {
	const task = {
		taskId: 'task-a',
		title: 'Keep the file',
		targetPackage: 'pkg',
		pathPrefixes: ['pkg'],
		authoredPaths: ['pkg/src/keep.ts'],
		removedPaths: ['pkg/src/old.ts'],
	};
	const specSummary = [
		'Ship the distance narrative that must stay out.',
		'',
		'Touched Surfaces:',
		'pkg/src/keep.ts',
		'pkg/src/only-prefix.ts',
		'pkg/src/old.ts',
		'',
		'Invariants & Constraints:',
		'Preserve the bounded context story.',
	].join('\n');
	const scoped = scopeSpecSummaryForTask({ specSummary, task });
	assert.match(scoped, /^### Current Task Scope/);
	assert.match(scoped, /Package-local files may be inspected for prior art/);
	assert.ok(scoped.includes('pkg/src/keep.ts'));
	assert.ok(scoped.includes('pkg/src/old.ts'));
	assert.equal(scoped.includes('pkg/src/only-prefix.ts'), false);
	assert.equal(scoped.includes('Ship the distance narrative that must stay out.'), false);
	assert.equal(scoped.includes('Preserve the bounded context story.'), false);
	assert.equal(scoped.includes('Invariants & Constraints:'), false);
});

test('@ac AC-02 @case AC-02.2 the working set lists a hash or a missing marker and no file body', () => {
	const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-boundary-'));
	try {
		const body = 'export const keepBody = 7;\n';
		fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(worktreeDir, 'src/keep.ts'), body);
		const block = formatWorkingSetBlock({
			worktreeDir,
			authoredPaths: ['src/keep.ts', 'src/missing.ts'],
		});
		const hash = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
		assert.match(block, new RegExp(`expected_file_hash: ${hash}`));
		assert.match(block, /totalLines: 2/);
		assert.match(block, /File: src\/missing\.ts \(missing\)/);
		assert.equal(block.includes(body.trim()), false);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('@ac AC-02 @case AC-02.3 the prompt leads with the task boundary and repeats it last', () => {
	const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-boundary-'));
	try {
		const input = {
			taskId: 'task-a',
			worktreeDir,
			authoredPaths: ['src/keep.ts'],
			removedPaths: ['src/old.ts'],
			specSummary: 'Ship the slice',
			acceptanceCriteria: ['AC-02: the boundary is visible. Given a missing file. Then the prompt lists it.'],
			verificationCommands: [['pnpm', 'run', 'test:unit']],
			agentsMd: 'Use pnpm',
		};
		const blocks = promptBlocks(input, '', []);
		const lines = blocks[0].split('\n');
		assert.equal(lines[0], IMPLEMENT);
		assert.equal(lines[1], 'Task: task-a');
		assert.equal(lines[2], '### Task boundary');
		const boundary = formatTaskBoundary(input);
		assert.match(boundary, /Files that must exist: src\/keep\.ts/);
		assert.match(boundary, /Not on disk: src\/keep\.ts/);
		assert.match(boundary, /Files that must be absent: src\/old\.ts/);
		assert.ok(blocks[0].includes(boundary));
		assert.equal(blocks.at(-1), boundary);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('@ac AC-02 @case AC-02.4 feedback sits after the repeated boundary and the working set has no file body', () => {
	const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-boundary-'));
	try {
		const body = 'export const keepBody = 7;\n';
		fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(worktreeDir, 'src/keep.ts'), body);
		const input = {
			taskId: 'task-a',
			worktreeDir,
			authoredPaths: ['src/keep.ts'],
			removedPaths: ['src/old.ts'],
		};
		const blocks = promptBlocks(input, 'the suite failed', []);
		const feedbackAt = blocks.findIndex((block) => block.startsWith('### Verification'));
		assert.ok(feedbackAt > 1);
		assert.equal(blocks[feedbackAt - 1], formatTaskBoundary(input));
		const workingSet = blocks[feedbackAt - 2];
		assert.match(workingSet, /^### Working set/);
		assert.equal(workingSet.includes('export const keepBody'), false);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('@ac AC-02 @case AC-02.5 an empty path list names no files that must be absent', () => {
	const blocks = promptBlocks({ taskId: 'task-a' }, '', []);
	const boundary = blocks.at(-1);
	assert.match(boundary, /Files that must exist: \(none\)\./);
	assert.equal(boundary.includes('Files that must be absent'), false);
	assert.equal(boundary.includes('Not on disk:'), false);
});
