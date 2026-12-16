import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { loopInput, openLoop, readTranscripts } from '../testing/minimal-executor-fixtures.ts';

const MISSING = 'AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/missing.ts';
const MISSING_PAIR = 'AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/missing.ts, src/missing.spec.ts';
const MISSING_BOTH = 'AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/a.ts, src/b.ts';
const MISSING_ONE = 'AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/b.ts';
const STILL = 'AUDIT_REQUIRED: Cannot complete until every removed path is absent. Still on disk: src/old.ts';
const complete = (summary = 'candidate') => ({ action: { kind: 'complete', summary } });

test('@ac AC-01 @case AC-01.1 a missing authored file continues once inside the attempt', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'complete-while-missing',
		script: [complete(), complete()],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			authoredPaths: ['src/missing.ts'],
			maxSourceEditIterations: 1,
		}));
		assert.equal(loop.governor.calls.length, 2);
		assert.equal(loop.governor.calls[0].attribution.nodeAttempt, 1);
		assert.equal(loop.governor.calls[1].attribution.nodeAttempt, 1);
		assert.match(loop.governor.calls[1].prompt, new RegExp(MISSING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
		assert.equal(commands, 0);
		assert.equal(readTranscripts(loop.fixture.artifacts.artifactsDir).length, 1);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'evidence-failed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.2 repeated missing completes use two model calls per attempt', async () => {
	for (const limit of [undefined, 1, 2]) {
		let commands = 0;
		const loop = openLoop({
			label: `complete-while-missing-budget-${limit ?? 'default'}`,
			script: Array.from({ length: 8 }, () => complete()),
			execCli: () => { commands += 1; return ''; },
		});
		try {
			const expected = limit ?? 3;
			const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
				auditGate: true,
				authoredPaths: ['src/missing.ts'],
				authoredTestPaths: ['src/missing.spec.ts'],
				...(limit === undefined ? {} : { maxSourceEditIterations: limit }),
			}));
			assert.deepEqual(result, {
				status: 'failed',
				failureReason: 'evidence-failed',
				attempts: expected,
				lastSummary: 'candidate',
				evidenceSummary: MISSING_PAIR,
			});
			assert.equal(loop.governor.calls.length, expected * 2);
			assert.equal(readTranscripts(loop.fixture.artifacts.artifactsDir).length, expected);
			assert.equal(commands, 0);
		} finally {
			await loop.close();
		}
	}
});

test('@ac AC-01 @case AC-01.3 a write that leaves the file missing keeps the sentence on the same attempt', async () => {
	const loop = openLoop({
		label: 'complete-while-missing-write',
		script: [
			complete('first'),
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: 'src/note.txt', content: 'edited\n' } } },
			complete('second'),
		],
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			authoredPaths: ['src/missing.ts'],
			maxSourceEditIterations: 1,
		}));
		const prompt = String(loop.governor.calls[2].prompt);
		assert.match(prompt, /Missing: src\/missing\.ts/);
		assert.equal(prompt.includes('candidateDigest'), false);
		assert.equal(prompt.includes('Previous check reported an issue'), false);
		assert.equal(fs.readFileSync(path.join(loop.worktreeDir, 'src/note.txt'), 'utf8'), 'edited\n');
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'evidence-failed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.4 creating the missing file lets the next complete verify', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'complete-after-create',
		script: [
			complete(),
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: 'src/missing.ts', content: 'export const value = 1;\n' } } },
			complete('done'),
		],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			authoredPaths: ['src/missing.ts'],
			maxSourceEditIterations: 1,
		}));
		assert.equal(commands, 1);
		assert.equal(result.status, 'completed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.5 a removed path continues until it is deleted', async () => {
	let blockedCommands = 0;
	const blocked = openLoop({
		label: 'removed-six-completes',
		script: Array.from({ length: 6 }, () => complete()),
		execCli: () => { blockedCommands += 1; return ''; },
	});
	let repairedCommands = 0;
	const repaired = openLoop({
		label: 'removed-then-deleted',
		script: [
			complete(),
			{ action: { kind: 'tool_call', toolName: 'delete_file', parameters: { path: 'src/old.ts' } } },
			complete('done'),
		],
		execCli: () => { repairedCommands += 1; return ''; },
	});
	try {
		fs.mkdirSync(path.join(blocked.worktreeDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(blocked.worktreeDir, 'src/old.ts'), 'export const old = 1;\n');
		const failed = await blocked.executor.execute(loopInput(blocked.worktreeDir, {
			auditGate: true,
			removedPaths: ['src/old.ts'],
		}));
		assert.equal(failed.status, 'failed');
		assert.equal(failed.failureReason, 'evidence-failed');
		assert.equal(failed.attempts, 3);
		assert.equal(readTranscripts(blocked.fixture.artifacts.artifactsDir).length, 3);
		assert.match(blocked.governor.calls[1].prompt, /Still on disk/);
		assert.equal(blockedCommands, 0);
		assert.match(String(failed.evidenceSummary), new RegExp(STILL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

		fs.mkdirSync(path.join(repaired.worktreeDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(repaired.worktreeDir, 'src/old.ts'), 'export const old = 1;\n');
		const finished = await repaired.executor.execute(loopInput(repaired.worktreeDir, {
			auditGate: true,
			removedPaths: ['src/old.ts'],
			maxSourceEditIterations: 1,
		}));
		assert.equal(finished.status, 'completed');
		assert.equal(finished.attempts, 1);
		assert.equal(repairedCommands, 1);
	} finally {
		await blocked.close();
		await repaired.close();
	}
});

test('@ac AC-01 a complete after one of two missing files is created continues once for the remaining sentence', async () => {
	let commands = 0;
	const loop = openLoop({
		label: 'complete-changed-missing-sentence',
		script: [
			complete('first'),
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: 'src/a.ts', content: 'export const a = 1;\n' } } },
			complete('partial'),
			complete('again'),
		],
		execCli: () => { commands += 1; return ''; },
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			authoredPaths: ['src/a.ts', 'src/b.ts'],
			maxSourceEditIterations: 1,
		}));
		assert.equal(loop.governor.calls.length, 4);
		for (const call of loop.governor.calls) assert.equal(call.attribution.nodeAttempt, 1);
		assert.equal(String(loop.governor.calls[2].prompt).includes(MISSING_BOTH), true);
		const continued = String(loop.governor.calls[3].prompt);
		assert.equal(continued.includes(MISSING_ONE), true);
		assert.equal(continued.includes(MISSING_BOTH), false);
		assert.equal(commands, 0);
		assert.equal(readTranscripts(loop.fixture.artifacts.artifactsDir).length, 1);
		assert.equal(fs.existsSync(path.join(loop.worktreeDir, 'src/a.ts')), true);
		assert.equal(fs.existsSync(path.join(loop.worktreeDir, 'src/b.ts')), false);
		assert.deepEqual(result, {
			status: 'failed',
			failureReason: 'evidence-failed',
			attempts: 1,
			lastSummary: 'again',
			evidenceSummary: MISSING_ONE,
		});
	} finally {
		await loop.close();
	}
});
