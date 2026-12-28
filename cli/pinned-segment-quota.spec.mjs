import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createImplementationGovernor } from '@evelbulgroz/model-usage-govenor';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { enabledFakePolicy, writePolicy } from '@evelbulgroz/model-usage-govenor/test-support';
import { withSegmentFixture } from '../testing/governor-segment-fixture.mjs';
import { createNativeCodexWorkspace } from './native-codex.ts';

const TIME = '2026-01-01T00:00:00Z';
const digest = 'a'.repeat(64);
const profile = 'codex';
const routeId = 'codex';
const request = { profile, routeId, consumer: 'agent-sdlc' };

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-quota-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const policy = enabledFakePolicy();
	policy.schemaVersion = '1.1.0';
	policy.segments = {
		accountingMode: 'segmented', instanceMaxSegments: 2, instanceMaxConcurrentSegments: 1,
		profiles: { [profile]: { consumer: 'agent-sdlc', routeId, kind: 'cli-segment', accountingMode: 'estimated-segment-cost',
			enabled: true, pricingApiRouteId: 'openai-compatible-quality', runtimeDigest: digest, credentialMode: 'dedicated-api-key',
			maxDurationMs: 1000, maxBridgeCalls: 4, reservationMicrousd: 100, runMaxSegments: 3, runMaxDurationMs: 3000, runMaxCostMicrousd: 1000 } },
	};
	const stateRoot = path.join(root, 'state');
	const options = { rootDir: root, stateRoot, policyPath: writePolicy(root, policy), localPolicyPath: null,
		machineLocalPolicyPath: null, ledgerWrites: 'readers-upgraded', signal: new AbortController().signal,
		codex: { binary: path.join(root, 'codex'), companion: path.join(root, 'host'), ca: path.join(root, 'ca'),
			artifactRoot: path.join(root, 'artifacts'), delegatedRoot: path.join(root, 'cgroup'), credentialEnv: 'CODEX_FIXTURE_KEY', version: '0.178.0' } };
	const ledger = new ModelUsageLedger({ stateRoot });
	ledger.ensureStorage();
	const record = (runId, usage, dispatched = true) => ledger.writeEnvelope(withSegmentFixture({
		runId, policyVersion: '1.1.0', pricingVersion: '1.0.0', createdAt: TIME, runDeadlineAt: '2026-01-01T01:00:00Z',
		attempts: [], operations: {}, reservations: [],
	}, { [`${runId}-segment`]: { closed: true, dispatched, usage } }));
	const assessor = createImplementationGovernor({ ...options, authorizeTask: () => false, authorizeRecovery: () => false,
		authorizeRun: () => false, bridge: { connect: () => assert.fail('unexpected bridge'), revokeAndDrain: () => assert.fail('unexpected drain') } });
	const { policyDigest } = assessor.assessImplementationRoute(request);
	const workspace = createNativeCodexWorkspace({ ...options, expectedPolicyDigest: policyDigest });
	return { record, assess: (value = request) => workspace.governor.assessImplementationRoute(value) };
}

const counted = { kind: 'missing' };

test('@ac AC-04 @case AC-04.1 two counted segments in two runs make the route ineligible', t => {
	const { record, assess } = fixture(t);
	record('run-1', counted);
	record('run-2', counted);
	const result = assess();
	assert.equal(result.eligible, false);
	assert.equal(result.reason, 'segment-quota');
});

test('@ac AC-04 @case AC-04.2 one counted segment does not give segment-quota', t => {
	const { record, assess } = fixture(t);
	record('run-1', counted);
	assert.notEqual(assess().reason, 'segment-quota');
});

test('@ac AC-04 @case AC-04.3 a proven-no-execution segment is not counted', t => {
	const { record, assess } = fixture(t);
	record('run-1', counted);
	record('run-2', { kind: 'proven-no-execution' }, false);
	assert.notEqual(assess().reason, 'segment-quota');
});

test('@ac AC-04 @case AC-04.4 a request for another route keeps route-not-eligible', t => {
	const { record, assess } = fixture(t);
	record('run-1', counted);
	record('run-2', counted);
	assert.equal(assess({ ...request, routeId: 'other' }).reason, 'route-not-eligible');
});
