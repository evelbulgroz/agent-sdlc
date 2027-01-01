import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedSliceSetup, failingExec, JSCPD_STDOUT, persistSnapshot } from '../testing/accepted-slice-preflight-fixture.mjs';
import { makeFixture } from '../testing/test-support.mjs';
import { executePreflightForSnapshot } from './preflight-gate.ts';

async function affected(name, allowedPathPrefixes) {
	const fixture = makeFixture(name, []);
	try {
		const bound = acceptedSliceSetup(fixture, persistSnapshot, { allowedPathPrefixes, ownerPlan: true });
		fixture.runtime.execCli = failingExec(JSCPD_STDOUT);
		const { snapshot } = await executePreflightForSnapshot(fixture.runtime, bound);
		assert.equal(snapshot.blockedReason, 'QUALITY_REVIEW_BLOCKED');
		const request = fixture.artifacts.readJson(snapshot.lastError.metadata.requestArtifact);
		assert.deepEqual(request.findings[0].finding.targetPaths, allowedPathPrefixes);
		return fixture.store.quality.getInterruptBinding(fixture.runId, request.interruptId);
	} finally {
		fixture.close();
	}
}

test('@ac AC-02 @case AC-02.1 packet paths name the earlier author and the slice author', async () => {
	const stored = await affected('accepted-owners-paths', ['services/billing/src/create.ts', 'services/billing/src/summary.ts']);
	assert.deepEqual(stored.affectedTaskIds, ['early-task', 'late-task']);
	assert.deepEqual(stored.expectedRevisions, [
		{ taskId: 'early-task', executionRevision: 0 }, { taskId: 'late-task', executionRevision: 0 },
	]);
});

test('@ac AC-02 @case AC-02.2 a directory prefix keeps only the checkpoint slice author', async () => {
	const stored = await affected('accepted-owners-directory', ['services/billing/src']);
	assert.deepEqual(stored.affectedTaskIds, ['late-task']);
});
