import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewPilotTaskCandidate } from './pilot-task-review.ts';

const candidateDigest = 'a'.repeat(64);
const expectedCases = ['AC-1.1'];
const checks = [{ taskId: 'approved-stage', exitCode: 0, assertionsPassed: 2 }];

test('rejects unbound package evidence before calling an independent reviewer', async () => {
	const packageEvidence = { candidateDigest, caseIds: expectedCases, checks };
	const input = {
		runId: 'test-run', worktreeDir: '/fixture', reviewDir: '/fixture',
		scope: ['pkg/example.test.ts'], expectedCases, taskIds: ['approved-stage'],
		measureCandidate: () => candidateDigest,
		diff: '', acceptanceCriteria: ['The approved case passes.'],
		touchedFiles: [{ path: 'pkg/example.test.ts', content: 'test("example @case AC-1.1", () => expect(true).toBe(true));' }],
		governor: { execute() { assert.fail('invalid package evidence reached the reviewer'); } },
		route: { routeId: 'xai-grok-quality', vendor: 'xai', model: 'grok-4.7' },
		settlementHash() { assert.fail('invalid package evidence reached settlement'); },
	};
	for (const evidence of [undefined, { ...packageEvidence, candidateDigest: 'b'.repeat(64) },
		{ ...packageEvidence, caseIds: [] }, { ...packageEvidence, caseIds: ['AC-1.2'] },
		{ ...packageEvidence, checks: [{ ...checks[0], taskId: 'other-stage' }] },
		{ ...packageEvidence, checks: [{ ...checks[0], exitCode: 1 }] }]) {
		await assert.rejects(reviewPilotTaskCandidate({ ...input, packageEvidence: evidence }), /approved candidate, package checks and case evidence/);
	}
	await assert.rejects(reviewPilotTaskCandidate({ ...input, packageEvidence, touchedFiles: [] }), /excerpt-has-no-assertion/);
});
