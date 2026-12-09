import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { makeRealGraphFixture } from '../testing/real-graph-fixture.ts';
import { validatePendingResponse } from './hitl.ts';

test('authorization interrupt validates candidate policy against the selected host root', () => {
	const fixture = makeRealGraphFixture('authorization-host', []);
	try {
		const envelope = createDefaultAuthorizationEnvelope({
			rootDir: fixture.rootDir,
			runId: fixture.runId,
			approvedSpecHash: 'a'.repeat(64),
			baseCommitSha: fixture.baseCommitSha,
			allowedPackages: ['services/billing'],
			allowedPathPrefixes: ['services/billing'],
		});
		const interrupt = { kind: 'authorization', interruptId: 'auth-1', stateHash: 'state-1' };
		const input = {
			rootDir: fixture.rootDir,
			state: {},
			interrupt,
			request: { baseCommitSha: fixture.baseCommitSha, approvedSpecHash: envelope.approvedSpecHash },
			response: { interruptId: interrupt.interruptId, stateHash: interrupt.stateHash, envelope },
		};
		assert.equal(validatePendingResponse(input).response.approvedPlanPolicyHash, envelope.approvedPlanPolicyHash);
		assert.throws(
			() => validatePendingResponse({ ...input, response: {
				...input.response, envelope: { ...envelope, candidateCoverage: { mode: 'reported' } },
			} }),
			{ code: 'AUTHORIZATION_INVALID' },
		);
	} finally {
		fixture.close();
	}
});
