import assert from 'node:assert/strict';
import test from 'node:test';
import { SdlcError } from '../policy/errors.ts';
import { openLoop } from '../testing/minimal-executor-fixtures.ts';
import { TaskExecutor } from './task-executor.ts';

test('exhausted checkpoint mismatch reaches task failure metadata with its candidate binding', async () => {
	const loop = openLoop({ label: 'task-mismatch', script: Array.from({ length: 3 }, () =>
		({ action: { kind: 'complete', summary: 'done' } })) });
	const sourceMismatch = {
		code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
		mismatches: [{ file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
			candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
			omittedCandidates: 0 }],
	};
	const updates = [];
	const executor = new TaskExecutor({
		governor: loop.governor, artifactStore: loop.fixture.artifacts, roleRegistry: loop.fixture.registry,
		runtimeStore: { updateTaskStatus: (...args) => updates.push(args) },
		execCli: () => '', gitCli: (_command, args) => args[0] === 'write-tree' ? 'c'.repeat(40) : '',
	});
	const task = { taskId: 'task-1', title: 'task', targetPackage: 'src', status: 'pending',
		baseCommitSha: 'a'.repeat(40), parentTreeSha: 'b'.repeat(40), pathPrefixes: ['src'],
		verificationCommand: ['pnpm', 'run', 'test:unit'] };
	try {
		await assert.rejects(executor.executeMinimalTask({
			runId: 'run-1', task, worktreeDir: loop.worktreeDir, packageJson: {}, allowedCommandPackages: [],
			acceptanceEvidenceCommand: null, scopedSpecSummary: '', acceptanceCriteria: [],
			effectiveTaskPromptContext: {}, agentsMd: '', parentTreeSha: 'b'.repeat(40), snapshot: null,
			completionValidator: null,
			qualityVerifyEvidence: async () => { throw new SdlcError('TASK_EXECUTION_FAILED', 'source mismatch', {
				operationId: 'evidence-1', receiptHash: 'a'.repeat(64), checkpointId: 'task-1',
				candidateTreeSha: 'c'.repeat(40), failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch,
			}); },
		}), error => {
			assert.equal(error.metadata.taskId, 'task-1');
			assert.equal(error.metadata.failureReason, 'evidence-failed');
			assert.equal(error.metadata.candidateTreeSha, 'c'.repeat(40));
			assert.deepEqual(error.metadata.sourceMismatch, sourceMismatch);
			return true;
		});
		assert.equal(updates.at(-1)[2].status, 'failed');
		assert.equal(loop.governor.calls.length, 3);
	} finally { await loop.close(); }
});
