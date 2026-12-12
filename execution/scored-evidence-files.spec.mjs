import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { openLoop } from '../testing/minimal-executor-fixtures.ts';
import { implementerSpecSummary } from './scored-evidence-files.ts';
import { TaskExecutor } from './task-executor.ts';

const SENTENCE = 'Package-local files may be inspected for prior art, but do NOT modify files outside the authorized mutation path prefixes.';
const FILE = 'packages/example/src/session/write.spec.ts';
const OTHER = 'packages/example/src/session/other.spec.ts';

function summary() {
	return `### Current Task Scope: session-write (Write sessions)\n${SENTENCE}`;
}

function row(extra) {
	return {
		obligationId: 'obligation-1',
		caseId: 'AC-04.1',
		owner: { kind: 'task', id: 'session-write' },
		observableOutcome: 'VISIBLE_OUTCOME_SHOULD_STAY_OUT',
		setupAction: 'SETUP_SHOULD_STAY_OUT',
		expectedResult: 'RESULT_SHOULD_STAY_OUT',
		profileId: 'unit-profile',
		implementationPaths: ['packages/example/src/session/write.ts'],
		testCases: [{ file: FILE, caseKey: 'AC-04.1' }],
		...extra,
	};
}

test('@ac AC-01 @case AC-01.1 one owned file is one bullet before the package-local sentence', () => {
	const text = implementerSpecSummary(summary(), [row()], 'session-write');
	assert.equal(text.includes(`Scored evidence files:\n- AC-04.1 ${FILE}\n${SENTENCE}`), true);
});

test('@ac AC-01 @case AC-01.2 two test files repeat the case id in array order', () => {
	const text = implementerSpecSummary(summary(), [row({ testCases: [{ file: FILE }, { file: OTHER }] })], 'session-write');
	assert.equal(text.includes(`- AC-04.1 ${FILE}\n- AC-04.1 ${OTHER}`), true);
});

test('@ac AC-01 @case AC-01.3 another task row adds no bullet', () => {
	const text = implementerSpecSummary(summary(), [row({ owner: { kind: 'task', id: 'other-task' } })], 'session-write');
	assert.equal(text, summary());
});

test('@ac AC-01 @case AC-01.4 a null case id adds no bullet', () => {
	const text = implementerSpecSummary(summary(), [row({ caseId: null })], 'session-write');
	assert.equal(text, summary());
});

test('a case id ending in .0 adds no bullet', () => {
	const text = implementerSpecSummary(summary(), [row({ caseId: 'AC-04.0' })], 'session-write');
	assert.equal(text, summary());
});

test('an empty evidence file adds no bullet', () => {
	const text = implementerSpecSummary(summary(), [row({ testCases: [{ file: '' }] })], 'session-write');
	assert.equal(text, summary());
});

test('a summary without the package-local sentence stays unchanged', () => {
	const bare = '### Current Task Scope: session-write (Write sessions)\n';
	const text = implementerSpecSummary(bare, [row()], 'session-write');
	assert.equal(text, bare);
	assert.equal(text.includes('Scored evidence files:'), false);
});

test('@ac AC-01 @case AC-01.5 a slice owner adds no bullet', () => {
	const text = implementerSpecSummary(summary(), [row({ owner: { kind: 'slice', id: 'session-write' } })], 'session-write');
	assert.equal(text, summary());
});

test('@ac AC-01 @case AC-01.6 obligation prose stays out of the summary', () => {
	const text = implementerSpecSummary(summary(), [row()], 'session-write');
	for (const hidden of ['VISIBLE_OUTCOME_SHOULD_STAY_OUT', 'SETUP_SHOULD_STAY_OUT', 'RESULT_SHOULD_STAY_OUT', 'unit-profile', 'obligation-1', 'write.ts']) {
		assert.equal(text.includes(hidden), false);
	}
});

test('@ac AC-02 @case AC-02.1 absent obligations leave the summary unchanged', () => {
	assert.equal(implementerSpecSummary(summary(), undefined, 'session-write'), summary());
});

test('@ac AC-02 @case AC-02.2 a non-array obligations field leaves the summary unchanged', () => {
	assert.equal(implementerSpecSummary(summary(), { caseId: 'AC-04.1' }, 'session-write'), summary());
});

test('@ac AC-02 @case AC-02.3 rows for other tasks leave the summary unchanged', () => {
	assert.equal(implementerSpecSummary(summary(), [row({ owner: { kind: 'task', id: 'other' } })], 'session-write'), summary());
});

function executor(loop) {
	return new TaskExecutor({
		governor: loop.governor,
		artifactStore: loop.fixture.artifacts,
		roleRegistry: loop.fixture.registry,
		runtimeStore: {
			updateTaskStatus() {},
			listEvents() {
				return [{ eventType: 'TASK_COMPLETED', payload: { taskId: 'session-write' } }];
			},
			appendEvent() {},
		},
		execCli: () => '',
		gitCli: () => '',
	});
}

async function firstPrompt(obligations) {
	const loop = openLoop({
		label: 'scored-header',
		script: [{ action: { kind: 'complete', summary: 'done' } }],
	});
	try {
		await executor(loop).executeMinimalTask({
			runId: 'run-1',
			task: {
				taskId: 'session-write', title: 'Write sessions', targetPackage: 'src', status: 'pending',
				baseCommitSha: 'a'.repeat(40), parentTreeSha: 'b'.repeat(40), pathPrefixes: ['src'],
				verificationCommand: ['pnpm', 'run', 'test:unit'],
			},
			worktreeDir: loop.worktreeDir,
			packageJson: {},
			allowedCommandPackages: [],
			acceptanceEvidenceCommand: null,
			scopedSpecSummary: summary(),
			acceptanceCriteria: [],
			effectiveTaskPromptContext: {},
			agentsMd: '',
			parentTreeSha: 'b'.repeat(40),
			snapshot: null,
			completionValidator: null,
			...(obligations === undefined ? {} : { evidenceObligations: obligations }),
		});
		return String(loop.governor.calls[0].prompt);
	} finally {
		await loop.close();
	}
}

test('@ac AC-03 @case AC-03.1 the first prompt names the owned evidence file', async () => {
	const prompt = await firstPrompt([row()]);
	assert.equal(prompt.includes(`- AC-04.1 ${FILE}`), true);
	assert.equal(prompt.includes('VISIBLE_OUTCOME_SHOULD_STAY_OUT'), false);
});

test('@ac AC-03 @case AC-03.2 omitted obligations leave the first prompt without the heading', async () => {
	const prompt = await firstPrompt(undefined);
	assert.equal(prompt.includes('Scored evidence files:'), false);
	assert.equal(prompt.includes(SENTENCE), true);
});

test('@ac AC-03 @case AC-03.3 the executor calls the plan reader and the summary formatter', () => {
	const source = fs.readFileSync(new URL('./task-executor.ts', import.meta.url), 'utf8');
	assert.equal(source.includes('planEvidenceObligations(taskPlan)'), true);
	assert.equal(source.includes('implementerSpecSummary('), true);
});
