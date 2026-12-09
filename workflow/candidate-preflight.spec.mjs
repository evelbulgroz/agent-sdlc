import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { canonicalJson, sha256 } from '../policy/contracts.ts';
import { initializeCandidateFixture } from '../testing/candidate-verification-fixture.ts';
import { makeFixture } from '../testing/test-support.mjs';
import { executePreflightForSnapshot } from './preflight-gate.ts';

test('@ac AC-03 @case AC-03.1 a mismatched candidate halts preflight and retains its closed diagnostic', async () => {
	const fixture = makeFixture('candidate-preflight-mismatch', []);
	try {
		const worktreeDir = `${fixture.runtimeDir}/candidate-worktree`;
		const { baseCommitSha, targetTreeSha } = initializeCandidateFixture(worktreeDir);
		const approvedSpecHash = 'a'.repeat(64);
		const initial = fixture.runtime.initialize({ runId: fixture.runId, goal: 'Verify candidate' });
		const snapshot = { ...initial, state: 'VERIFYING_PREFLIGHT', approvedSpecHash,
			worktreePath: worktreeDir, integrationWorktreePath: worktreeDir, targetTreeSha, activeGeneration: 0 };
		fixture.store.database.prepare('UPDATE runs SET state = ?, state_json = ?, state_hash = ? WHERE run_id = ?')
			.run(snapshot.state, canonicalJson(snapshot), sha256(snapshot), fixture.runId);
		fixture.store.saveAuthorization(createDefaultAuthorizationEnvelope({ runId: fixture.runId,
			approvedSpecHash, baseCommitSha, allowedPackages: ['services/billing'], allowedPathPrefixes: ['services/billing'] }));
		fs.writeFileSync(`${worktreeDir}/unexpected.ts`, 'export const value = 1;\n');
		let calls = 0;
		fixture.runtime.execCli = () => { calls++; return ''; };
		const result = await executePreflightForSnapshot(fixture.runtime, snapshot);
		assert.equal(result.snapshot.blockedReason, 'PREFLIGHT_FAILED');
		assert.equal(result.snapshot.lastError.code, 'PREFLIGHT_FAILED');
		assert.deepEqual(result.snapshot.lastError.metadata.candidateVerification, {
			reason: 'CANDIDATE_MISMATCH', candidateTreeSha: targetTreeSha, unverifiedPaths: ['unexpected.ts'],
		});
		assert.equal(calls, 0);
	} finally {
		fixture.close();
	}
});
