import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loopInput, openLoop, readTranscripts } from '../testing/minimal-executor-fixtures.ts';
import { unchangedSkippedTestSentence } from './minimal-verification.ts';
import { TaskExecutor } from './task-executor.ts';

const FLOW = 'e2e/flow.spec.ts';
const SENTENCE = 'AUDIT_REQUIRED: Cannot complete until this pre-existing authored test path differs from the task parent. The passing command does not run it. Unchanged: e2e/flow.spec.ts';
const SAME = Buffer.from('same\n');
const OID = 'c'.repeat(40);
const BLOB_LINE = `100644 blob ${OID}\tpkg/e2e/flow.spec.ts\n`;
const complete = (summary = 'candidate') => ({ action: { kind: 'complete', summary } });

function seed(worktreeDir, rel, bytes) {
	const absolute = path.join(worktreeDir, rel);
	fs.mkdirSync(path.dirname(absolute), { recursive: true });
	fs.writeFileSync(absolute, bytes);
}

function parentGit({ lsTree, blobStatus = 0, existsStatus = 0 }) {
	return (_command, args) => {
		if (args[0] === 'ls-tree') {
			if (lsTree instanceof Error) throw lsTree;
			return lsTree;
		}
		if (args[0] === 'cat-file' && args[1] === '-e') {
			if (existsStatus !== 0) throw Object.assign(new Error('cat-file -e'), { status: existsStatus });
			return '';
		}
		if (args[0] === 'cat-file' && args[1] === 'blob') {
			if (blobStatus !== 0) throw Object.assign(new Error('cat-file blob'), { status: blobStatus });
			return SAME;
		}
		return '';
	};
}

function unchangedList(prompt) {
	const marker = 'Unchanged: ';
	const at = String(prompt).indexOf(marker);
	assert.notEqual(at, -1);
	return String(prompt).slice(at + marker.length).split('\n')[0];
}

async function runChart(loop, gitCli, statuses) {
	const executor = new TaskExecutor({
		governor: loop.governor,
		artifactStore: loop.fixture.artifacts,
		roleRegistry: loop.fixture.registry,
		runtimeStore: {
			updateTaskStatus(_runId, _taskId, patch) { statuses.push(patch.status); },
			listEvents() { return []; },
			appendEvent() {},
		},
		execCli: loop.executor.execCli,
		gitCli,
	});
	return executor.executeMinimalTask({
		runId: 'run-1',
		task: {
			taskId: 'chart-page',
			title: 'chart',
			targetPackage: 'pkg',
			status: 'pending',
			baseCommitSha: 'a'.repeat(40),
			parentTreeSha: 'b'.repeat(40),
			pathPrefixes: ['pkg'],
			verificationCommand: ['pnpm', '--filter', '@fixture/pkg', 'test'],
			authoredPaths: ['pkg/src/page.spec.tsx', 'pkg/e2e/flow.spec.ts'],
		},
		worktreeDir: loop.worktreeDir,
		packageJson: { name: '@fixture/pkg', scripts: { test: 'vitest run', 'test:e2e': 'playwright test' } },
		allowedCommandPackages: ['@fixture/pkg'],
		acceptanceEvidenceCommand: null,
		scopedSpecSummary: '',
		acceptanceCriteria: [],
		effectiveTaskPromptContext: {},
		agentsMd: '',
		parentTreeSha: 'b'.repeat(40),
		snapshot: null,
		completionValidator: null,
	});
}

test('@ac AC-02 @case AC-02.1 a matching skipped test stays inside the attempt', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'unchanged-stay',
		script: [complete(), complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, FLOW, SAME);
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			skippedTestPaths: [FLOW],
			readParentFile: () => SAME,
		}));
		assert.equal(loop.governor.calls.length, 2);
		assert.equal(loop.governor.calls[1].attribution.nodeAttempt, 1);
		assert.equal(String(loop.governor.calls[1].prompt).includes(SENTENCE), true);
		assert.equal(commands, 0);
		assert.equal(readTranscripts(loop.fixture.artifacts.artifactsDir).length, 1);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'evidence-failed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.2 a write that changes the skipped bytes lets verification run once', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'unchanged-edited',
		script: [
			complete(),
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: FLOW, content: 'changed\n' } } },
			complete('done'),
		],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, FLOW, SAME);
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			skippedTestPaths: [FLOW],
			readParentFile: () => SAME,
			allowedWritePathPrefixes: ['e2e'],
		}));
		assert.equal(commands, 1);
		assert.equal(result.status, 'completed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.3 a null parent does not emit Unchanged and verification runs', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'null-parent',
		script: [complete(), complete('done')],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, FLOW, SAME);
		await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			skippedTestPaths: [FLOW],
			readParentFile: () => null,
		}));
		assert.equal(commands > 0, true);
		assert.equal(loop.governor.calls.some((call) => String(call.prompt).includes('Unchanged:')), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.4 an empty skipped list does not emit Unchanged and verification runs', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'empty-skipped',
		script: [complete(), complete('done')],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, FLOW, SAME);
		await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			skippedTestPaths: [],
			readParentFile: () => SAME,
		}));
		assert.equal(commands > 0, true);
		assert.equal(loop.governor.calls.some((call) => String(call.prompt).includes('Unchanged:')), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.5 a missing authored skipped path reports Missing and not Unchanged', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'missing-skipped',
		script: [complete(), complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			authoredPaths: [FLOW],
			skippedTestPaths: [FLOW],
			readParentFile: () => SAME,
		}));
		const prompt = String(loop.governor.calls[1].prompt);
		assert.equal(prompt.includes('Missing:'), true);
		assert.equal(prompt.includes('Unchanged:'), false);
		assert.equal(commands, 0);
		assert.equal(result.failureReason, 'evidence-failed');
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.6 a removed path still on disk wins over an unchanged skipped test', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'removed-before-unchanged',
		script: [complete(), complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'src/old.ts', 'old\n');
		seed(loop.worktreeDir, FLOW, SAME);
		await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			maxSourceEditIterations: 1,
			removedPaths: ['src/old.ts'],
			skippedTestPaths: [FLOW],
			readParentFile: () => SAME,
		}));
		const prompt = String(loop.governor.calls[1].prompt);
		assert.equal(prompt.includes('Still on disk:'), true);
		assert.equal(prompt.includes('Unchanged:'), false);
		assert.equal(commands, 0);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.7 two matching skipped paths stay in authored order', () => {
	const loop = openLoop({ label: 'two-unchanged', script: [] });
	try {
		seed(loop.worktreeDir, 'e2e/a.spec.ts', SAME);
		seed(loop.worktreeDir, 'e2e/b.spec.ts', SAME);
		const sentence = unchangedSkippedTestSentence(
			loop.worktreeDir,
			['e2e/a.spec.ts', 'e2e/b.spec.ts'],
			() => SAME,
		);
		assert.equal(sentence?.endsWith('Unchanged: e2e/a.spec.ts, e2e/b.spec.ts'), true);
	} finally {
		loop.fixture.close();
		fs.rmSync(loop.worktreeDir, { recursive: true, force: true });
	}
});

test('@ac AC-02 @case AC-02.8 executeMinimalTask names only the unchanged skipped e2e path', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'parent-blob-match',
		script: [complete(), complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'pkg/e2e/flow.spec.ts', SAME);
		await assert.rejects(runChart(loop, parentGit({ lsTree: BLOB_LINE }), []));
		const list = unchangedList(loop.governor.calls[1].prompt);
		assert.equal(list.includes('pkg/e2e/flow.spec.ts'), true);
		assert.equal(list.includes('pkg/src/page.spec.tsx'), false);
		assert.equal(commands, 0);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.9 a confirmed missing parent path lets verification run', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'parent-path-missing',
		script: [complete(), complete('done')],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'pkg/e2e/flow.spec.ts', SAME);
		await runChart(loop, parentGit({ lsTree: '' }), []).catch(() => {});
		assert.equal(commands > 0, true);
		assert.equal(loop.governor.calls.some((call) => String(call.prompt).includes('Unchanged:')), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.10 an unexpected cat-file failure fails the task before verification', async () => {
	let commands = 0;
	const statuses = [];
	const loop = openLoop({
		label: 'cat-file-failed',
		script: [complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'pkg/e2e/flow.spec.ts', SAME);
		await assert.rejects(
			runChart(loop, parentGit({ lsTree: BLOB_LINE, blobStatus: 128, existsStatus: 0 }), statuses),
			(error) => error.status === 128,
		);
		assert.deepEqual(statuses, ['failed']);
		assert.equal(commands, 0);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.11 an unexpected ls-tree failure fails the task before verification', async () => {
	let commands = 0;
	const statuses = [];
	const loop = openLoop({
		label: 'ls-tree-failed',
		script: [complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'pkg/e2e/flow.spec.ts', SAME);
		const failure = Object.assign(new Error('ls-tree'), { status: 128 });
		await assert.rejects(
			runChart(loop, parentGit({ lsTree: failure }), statuses),
			(error) => error.status === 128,
		);
		assert.deepEqual(statuses, ['failed']);
		assert.equal(commands, 0);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.12 a confirmed missing blob lets verification run', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'blob-missing',
		script: [complete(), complete('done')],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		seed(loop.worktreeDir, 'pkg/e2e/flow.spec.ts', SAME);
		await runChart(loop, parentGit({ lsTree: BLOB_LINE, blobStatus: 128, existsStatus: 1 }), []).catch(() => {});
		assert.equal(commands > 0, true);
		assert.equal(loop.governor.calls.some((call) => String(call.prompt).includes('Unchanged:')), false);
	} finally {
		await loop.close();
	}
});
