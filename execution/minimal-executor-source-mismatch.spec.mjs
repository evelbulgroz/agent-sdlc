import assert from 'node:assert/strict';
import test from 'node:test';
import { SdlcError } from '../policy/errors.ts';
import { loopInput, openLoop, readTranscripts } from '../testing/minimal-executor-fixtures.ts';

const sourceMismatch = {
	code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
	mismatches: [{ file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
		candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
		omittedCandidates: 0 }],
};
const metadata = { operationId: 'evidence-1', receiptHash: 'a'.repeat(64), checkpointId: 'task-1',
	candidateTreeSha: 'b'.repeat(40), failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch };

test('@ac AC-04 @case AC-04.2 retry feedback and exhausted result retain bound mismatch details', async () => {
	const loop = openLoop({ label: 'mismatch-feedback', script: [
		{ action: { kind: 'complete', summary: 'first' } }, { action: { kind: 'complete', summary: 'second' } },
	] });
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			maxSourceEditIterations: 2,
			verifyCheckpointEvidence: async () => { throw new SdlcError('TASK_EXECUTION_FAILED',
				'expected src/check.spec.ts observed src/other.spec.ts', metadata); },
		}));
		assert.equal(result.status, 'failed');
		assert.equal(result.attempts, 2);
		assert.deepEqual(result.checkpointFailure.sourceMismatch, sourceMismatch);
		assert.equal(result.checkpointFailure.candidateTreeSha, 'b'.repeat(40));
		assert.match(loop.governor.calls[1].prompt, /expected src\/check\.spec\.ts observed src\/other\.spec\.ts/);
		const transcripts = readTranscripts(loop.fixture.artifacts.artifactsDir);
		assert.deepEqual(transcripts[1].checkpointFailure, result.checkpointFailure);
	} finally { await loop.close(); }
});
