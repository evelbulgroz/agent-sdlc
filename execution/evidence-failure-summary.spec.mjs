import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { SdlcError } from '../policy/errors.ts';
import { loopInput, openLoop } from '../testing/minimal-executor-fixtures.ts';
import { TaskExecutor } from './task-executor.ts';

const REMOVED = 'services/billing/src/old.ts';
const REMOVED_SENTENCE = `AUDIT_REQUIRED: Cannot complete until every removed path is absent. Still on disk: ${REMOVED}`;
const MISSING_SENTENCE = 'AUDIT_REQUIRED: Cannot complete until all authoredPaths and authoredTestPaths exist on disk. Missing: src/missing.ts, src/missing.spec.ts';

async function runMinimal(label, { execCli, completionValidator, turns = 4, ...extra } = {}) {
	const loop = openLoop({
		label,
		script: Array.from({ length: turns }, () => ({ action: { kind: 'complete', summary: 'candidate' } })),
		...(execCli ? { execCli } : {}),
		...(completionValidator ? { completionValidator } : {}),
	});
	try {
		const result = await loop.executor.execute({ ...loopInput(loop.worktreeDir), ...extra });
		return { result, prompts: loop.governor.calls.map((call) => String(call.prompt)) };
	} finally {
		await loop.close();
	}
}

function failedCommand(stdout) {
	const error = new Error('suite failed');
	error.status = 1;
	error.stdout = { toString: () => stdout };
	throw error;
}

test('@ac AC-01 @case AC-01.1 static feedback is the evidence summary after three attempts', async () => {
	const { result } = await runMinimal('static-summary', {
		completionValidator: Object.assign(() => ({ pass: true }), { staticCheck: () => 'ac-coverage failed' }),
	});
	assert.equal(result.evidenceSummary, 'ac-coverage failed');
	assert.equal(result.failureReason, 'evidence-failed');
	assert.equal(result.attempts, 3);
});

test('@ac AC-01 @case AC-01.2 execution feedback is the evidence summary', async () => {
	const { result } = await runMinimal('execution-summary', {
		completionValidator: () => ({ pass: false, auditRequired: true, summary: 'Required evidence is absent' }),
		auditGate: true,
	});
	assert.equal(result.evidenceSummary, 'Required evidence is absent');
	assert.equal(result.failureReason, 'evidence-failed');
});

test('@ac AC-01 @case AC-01.3 a missing authored file stores the missing-path sentence', async () => {
	const { result } = await runMinimal('missing-summary', {
		auditGate: true,
		authoredPaths: ['src/missing.ts'],
		authoredTestPaths: ['src/missing.spec.ts'],
		turns: 6,
	});
	assert.equal(result.evidenceSummary, MISSING_SENTENCE);
	assert.equal(result.status, 'failed');
});

test('@ac AC-01 @case AC-01.4 a checkpoint timeout stores the error message', async () => {
	const { result } = await runMinimal('timeout-summary', {
		verifyCheckpointEvidence: async () => { throw new Error('Evidence command timed out'); },
	});
	assert.equal(result.evidenceSummary, 'Evidence command timed out');
	assert.equal(result.failureReason, 'evidence-failed');
});

test('@ac AC-01 @case AC-01.5 a 600 character repair string is sliced to 500 and the next prompt keeps all 600', async () => {
	const long = 'x'.repeat(600);
	const capped = 'x'.repeat(500);
	const fromSummary = await runMinimal('slice-summary', {
		completionValidator: () => ({ pass: false, summary: long }),
	});
	assert.equal(fromSummary.result.evidenceSummary, capped);
	assert.equal(fromSummary.result.failureReason, 'evidence-failed');
	assert.equal(fromSummary.prompts[1].includes(long), true);
	const fromOutput = await runMinimal('slice-output', {
		execCli: () => long,
		completionValidator: () => ({ pass: false, summary: '' }),
	});
	assert.equal(fromOutput.result.evidenceSummary, capped);
	assert.equal(fromOutput.prompts[1].includes(long), true);
	assert.equal(fromOutput.result.attempts, 3);
});

test('@ac AC-01 @case AC-01.6 a verification failure stores no evidence summary', async () => {
	const { result } = await runMinimal('verification-failed-summary', {
		execCli: () => failedCommand('suite stdout'),
	});
	assert.equal(result.failureReason, 'verification-failed');
	assert.equal(result.evidenceSummary, undefined);
	assert.equal(result.attempts, 3);
});

test('@ac AC-01 @case AC-01.7 a removed path still on disk stores the removed-path sentence', async () => {
	const loop = openLoop({
		label: 'removed-summary',
		script: Array.from({ length: 6 }, () => ({ action: { kind: 'complete', summary: 'candidate' } })),
	});
	try {
		fs.mkdirSync(path.dirname(path.join(loop.worktreeDir, REMOVED)), { recursive: true });
		fs.writeFileSync(path.join(loop.worktreeDir, REMOVED), 'old\n');
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			auditGate: true,
			removedPaths: [REMOVED],
		}));
		assert.equal(result.evidenceSummary, REMOVED_SENTENCE);
		assert.equal(result.failureReason, 'evidence-failed');
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.8 absent or empty evidence summary uses suite stdout', async () => {
	for (const summary of [undefined, '']) {
		const { result } = await runMinimal(`stdout-${summary === '' ? 'empty' : 'absent'}`, {
			execCli: () => 'suite stdout',
			completionValidator: () => ({ pass: false, ...(summary === undefined ? {} : { summary }) }),
		});
		assert.equal(result.evidenceSummary, 'suite stdout');
		assert.equal(result.failureReason, 'evidence-failed');
	}
});

test('a whitespace-only evidence summary is kept', async () => {
	const { result } = await runMinimal('whitespace-summary', {
		execCli: () => 'suite stdout',
		completionValidator: () => ({ pass: false, summary: ' \n\t' }),
	});
	assert.equal(result.evidenceSummary, ' \n\t');
	assert.equal(result.failureReason, 'evidence-failed');
});

test('@ac AC-01 @case AC-01.9 absent or empty summary and output omit the evidence summary', async () => {
	for (const summary of [undefined, '']) {
		const { result } = await runMinimal(`omit-${summary === '' ? 'empty' : 'absent'}`, {
			execCli: () => '',
			completionValidator: () => ({ pass: false, ...(summary === undefined ? {} : { summary }) }),
		});
		assert.deepEqual(result, {
			status: 'failed',
			failureReason: 'evidence-failed',
			attempts: 3,
			lastSummary: 'candidate',
		});
	}
});

function taskExecutor(loop, gitCli) {
	return new TaskExecutor({
		governor: loop.governor,
		artifactStore: loop.fixture.artifacts,
		roleRegistry: loop.fixture.registry,
		runtimeStore: { updateTaskStatus() {} },
		execCli: () => '',
		gitCli: gitCli ?? (() => ''),
	});
}

const minimalTask = (loop) => ({
	runId: 'run-1',
	task: {
		taskId: 'task-1', title: 'task', targetPackage: 'src', status: 'pending',
		baseCommitSha: 'a'.repeat(40), parentTreeSha: 'b'.repeat(40), pathPrefixes: ['src'],
		verificationCommand: ['pnpm', 'run', 'test:unit'],
	},
	worktreeDir: loop.worktreeDir,
	packageJson: {},
	allowedCommandPackages: [],
	acceptanceEvidenceCommand: null,
	scopedSpecSummary: '',
	acceptanceCriteria: [],
	effectiveTaskPromptContext: {},
	agentsMd: '',
	parentTreeSha: 'b'.repeat(40),
	snapshot: null,
});

test('@ac AC-02 @case AC-02.4 thrown metadata keeps the capped summary and the implementer text', async () => {
	const loop = openLoop({
		label: 'thrown-summary',
		script: Array.from({ length: 3 }, () => ({ action: { kind: 'complete', summary: 'candidate' } })),
	});
	try {
		await assert.rejects(
			taskExecutor(loop).executeMinimalTask({
				...minimalTask(loop),
				completionValidator: () => ({ pass: false, summary: 'ac-coverage failed' }),
			}),
			(error) => {
				assert.equal(error.metadata.evidenceSummary, 'ac-coverage failed');
				assert.equal(error.metadata.lastSummary, 'candidate');
				assert.equal(error.metadata.failureReason, 'evidence-failed');
				assert.equal(
					error.message,
					"Implementer failed for task task-1: evidence-failed. ac-coverage failed (implementer's last message: candidate)",
				);
				return true;
			},
		);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.5 a source-mismatch checkpoint keeps its binding and the error message', async () => {
	const sourceMismatch = {
		code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
		mismatches: [{
			file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
			candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
			omittedCandidates: 0,
		}],
	};
	const loop = openLoop({
		label: 'mismatch-summary',
		script: Array.from({ length: 3 }, () => ({ action: { kind: 'complete', summary: 'done' } })),
	});
	try {
		await assert.rejects(
			taskExecutor(loop, (_command, args) => args[0] === 'write-tree' ? 'c'.repeat(40) : '').executeMinimalTask({
				...minimalTask(loop),
				completionValidator: null,
				qualityVerifyEvidence: async () => {
					throw new SdlcError('TASK_EXECUTION_FAILED', 'source mismatch', {
						operationId: 'evidence-1', receiptHash: 'a'.repeat(64), checkpointId: 'task-1',
						candidateTreeSha: 'c'.repeat(40), failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch,
					});
				},
			}),
			(error) => {
				assert.equal(error.metadata.evidenceSummary, 'source mismatch');
				assert.equal(error.metadata.lastSummary, 'done');
				assert.equal(error.metadata.candidateTreeSha, 'c'.repeat(40));
				assert.deepEqual(error.metadata.sourceMismatch, sourceMismatch);
				assert.equal(error.metadata.failureReason, 'evidence-failed');
				return true;
			},
		);
	} finally {
		await loop.close();
	}
});

test('a source write keeps a missing authored path in the next prompt', async () => {
	const loop = openLoop({
		label: 'keep-missing-path',
		script: [
			{ action: { kind: 'complete', summary: 'first' } },
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: 'src/note.txt', content: 'edited\n' } } },
			{ action: { kind: 'complete', summary: 'second' } },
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

test('a source write keeps a removed path that is still on disk', async () => {
	const loop = openLoop({
		label: 'keep-removed-path',
		script: [
			{ action: { kind: 'complete', summary: 'first' } },
			{ action: { kind: 'tool_call', toolName: 'write_file', parameters: { path: 'src/note.txt', content: 'edited\n' } } },
			{ action: { kind: 'complete', summary: 'second' } },
		],
	});
	try {
		fs.mkdirSync(path.join(loop.worktreeDir, 'src'), { recursive: true });
		fs.writeFileSync(path.join(loop.worktreeDir, 'src/old.ts'), 'export const old = 1;\n');
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			removedPaths: ['src/old.ts'],
			maxSourceEditIterations: 1,
		}));
		const prompt = String(loop.governor.calls[2].prompt);
		assert.match(prompt, /Still on disk: src\/old\.ts/);
		assert.equal(prompt.includes('Previous check reported an issue'), false);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'evidence-failed');
		assert.equal(result.attempts, 1);
	} finally {
		await loop.close();
	}
});
