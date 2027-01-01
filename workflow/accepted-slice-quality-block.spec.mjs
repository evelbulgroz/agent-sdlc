import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptedSliceSetup, failingExec, JSCPD_STDOUT, persistSnapshot } from '../testing/accepted-slice-preflight-fixture.mjs';
import { makeFixture } from '../testing/test-support.mjs';
import { executePreflightForSnapshot } from './preflight-gate.ts';

async function run(name, options, stdout = JSCPD_STDOUT) {
	const fixture = makeFixture(name, []);
	try {
		const bound = acceptedSliceSetup(fixture, persistSnapshot, options);
		fixture.runtime.execCli = failingExec(stdout);
		const { snapshot } = await executePreflightForSnapshot(fixture.runtime, bound);
		const pending = snapshot.pendingInterruptId;
		const request = snapshot.lastError?.metadata?.requestArtifact
			? fixture.artifacts.readJson(snapshot.lastError.metadata.requestArtifact) : null;
		return { snapshot, pending, request };
	} finally {
		fixture.close();
	}
}

test('@ac AC-01 @case AC-01.1 an accepted slice quality failure opens a correction card', async () => {
	const { snapshot, request } = await run('accepted-slice-quality');
	assert.equal(snapshot.blockedReason, 'QUALITY_REVIEW_BLOCKED');
	const failure = snapshot.lastError.metadata.integrationFailure;
	assert.equal(failure.haltPath, 'QUALITY_CHECKPOINT_PREFLIGHT');
	assert.equal(failure.continuation, 'approve-correction');
	assert.deepEqual(request.allowedActions, ['approve-correction']);
	assert.equal(request.findings[0].finding.classification, 'quality_failure');
});

test('@ac AC-01 @case AC-01.2 an accepted slice test failure keeps the retired halt', async () => {
	const { snapshot, pending } = await run('accepted-slice-test-failure', {}, '');
	assert.equal(snapshot.state, 'ESCALATED');
	assert.equal(snapshot.blockedReason, 'AUTONOMOUS_REPAIR_RETIRED');
	assert.ok(!pending);
});

test('@ac AC-01 @case AC-01.3 a binding that matches no closure keeps the retired halt', async () => {
	const { snapshot, pending } = await run('accepted-slice-stale-binding', { bindingMatches: false });
	assert.equal(snapshot.state, 'ESCALATED');
	assert.equal(snapshot.blockedReason, 'AUTONOMOUS_REPAIR_RETIRED');
	assert.ok(!pending);
});

test('@ac AC-03 @case AC-03.1 a final checkpoint does not take the accepted-slice bind', async () => {
	const { snapshot } = await run('accepted-slice-final', { kind: 'final' });
	assert.notEqual(snapshot.blockedReason, 'QUALITY_REVIEW_BLOCKED');
});

test('@ac AC-03 @case AC-03.2 a reviewing slice is blocked once by the first bind', async () => {
	const { snapshot, request } = await run('accepted-slice-reviewing', { closureStatus: 'reviewing' });
	assert.equal(snapshot.blockedReason, 'QUALITY_REVIEW_BLOCKED');
	assert.equal(snapshot.lastError.metadata.integrationFailure.haltPath, 'QUALITY_CHECKPOINT_PREFLIGHT');
	assert.equal(request.findings.length, 1);
});
