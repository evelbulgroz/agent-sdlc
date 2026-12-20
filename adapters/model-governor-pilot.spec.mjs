import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RepositoryModelGovernor } from './model-governor.ts';

const pilotApi = {
	scopeId: 'offline-pilot',
	registrationHash: 'a'.repeat(64),
	routes: [
		{ phase: 'implementation', profile: 'implementer', routeId: 'baseline-route' },
		{ phase: 'qa', profile: 'critic-review', routeId: 'critic-route' },
	],
};
const request = (phase, profile) => ({ operationId: 'attempt', profile, attribution: { phase } });

function entrypoint(t, version) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-api-pilot-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const governorPath = path.join(root, 'governor.mjs');
	fs.writeFileSync(governorPath, `
		export const PILOT_API_VERSION = ${JSON.stringify(version)};
		export async function assessReservation(request, options) { return options; }
		export async function executeOperation(request, options) {
			return { schemaVersion: '1.0.0', status: 'succeeded', operationId: request.operationId, output: options };
		}
	`);
	return governorPath;
}

test('engine pins the correct pilot route for assessment and execution and passes both policy paths', async (t) => {
	const governor = new RepositoryModelGovernor({
		governorPath: entrypoint(t, '1.0.0'), pilotApi, policyPath: 'approved-policy.json', localPolicyPath: 'overlay.json',
	});
	const assessed = await governor.assertCanReserve(request('implementation', 'implementer'));
	const executed = await governor.execute(request('qa', 'critic-review'));
	for (const [options, routeId] of [[assessed, 'baseline-route'], [executed.output, 'critic-route']]) {
		assert.deepEqual(options.pilotApi, { scopeId: pilotApi.scopeId, registrationHash: pilotApi.registrationHash, routeId });
		assert.equal(options.policyPath, path.resolve('approved-policy.json'));
		assert.equal(options.defaultLocalPolicyPath, path.resolve('overlay.json'));
	}
	await assert.rejects(governor.execute(request('spec', 'critic-review')), { code: 'OPERATION_NOT_PERMITTED' });
	await assert.rejects(governor.assertCanReserve({}), { code: 'OPERATION_NOT_PERMITTED' });
});

test('an older governor cannot silently accept a scoped assessment or execution', async (t) => {
	const governor = new RepositoryModelGovernor({ governorPath: entrypoint(t, undefined), pilotApi });
	for (const call of ['assertCanReserve', 'execute']) {
		await assert.rejects(governor[call](request('qa', 'critic-review')), {
			code: 'GOVERNOR_UNAVAILABLE', message: /does not support shared pilot API reservations/,
		});
	}
	assert.throws(() => new RepositoryModelGovernor({ executeOptions: { pilotApi: {} } }), { code: 'GOVERNOR_UNAVAILABLE' });
});
