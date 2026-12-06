import assert from 'node:assert/strict';
import test from 'node:test';
import { humanResult } from './human-result.ts';
import { projectTasks } from './status-document.ts';
import { shellWatch } from './shell-driver.ts';
import { sourceMismatchStatus } from './source-mismatch-status.ts';

const sourceMismatch = {
	code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
	mismatches: [{ file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
		candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
		omittedCandidates: 0 }],
};
const metadata = { taskId: 'task-1', sourceMismatch };

test('@ac AC-05 @case AC-05.1 projected JSON and human status keep the failure bound to its task', async () => {
	const plan = { tasks: [
		{ taskId: 'task-1', status: 'failed', targetPackage: 'src' },
		{ taskId: 'task-2', status: 'failed', targetPackage: 'src' },
	] };
	const tasks = projectTasks(plan, { lastError: { metadata } });
	assert.deepEqual(tasks[0].failureMetadata, metadata);
	assert.equal(tasks[1].failureMetadata, undefined);
	const status = { runId: 'run-1', state: 'HALTED', tasks, continuation: { action: 'stop', reason: 'HALTED' } };
	assert.match(humanResult('status', status), /obligation-1.*src\/check\.spec\.ts.*src\/other\.spec\.ts/);
	let stderr = '';
	await shellWatch({ runId: 'run-1', rootDir: '.', streams: { stderr: { write: text => { stderr += text; } } },
		runCliFn: async () => ({ exitCode: 0, result: status, human: '' }) });
	assert.match(stderr, /obligation-1.*src\/check\.spec\.ts.*src\/other\.spec\.ts/);
	assert.equal(status.continuation.reason, 'HALTED');
});

test('@ac AC-05 @case AC-05.2 legacy and malformed status metadata do not invent source identities', () => {
	assert.deepEqual(sourceMismatchStatus({ tasks: [{ id: 'old', failureMetadata: { failureReason: 'evidence-failed' } }] }), []);
	assert.deepEqual(sourceMismatchStatus({ tasks: [{ id: 'bad', failureMetadata: { sourceMismatch: { ...sourceMismatch, raw: 'secret' } } }] }), []);
});
