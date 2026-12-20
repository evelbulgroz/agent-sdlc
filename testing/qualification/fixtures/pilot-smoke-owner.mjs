import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPilotSmokePolicy, PILOT_SMOKE_PROBE as probe, pilotSmokeApiRequest, preparePilotSmokeManifest } from '../../../policy/pilot-smoke-manifest.ts';
import { runPilotSmokePair } from '../../../workflow/pilot-smoke-runner.ts';
import { makeConnectFixture } from './codex-connect-fixture.mjs';
import { executeNativeFixture, nativeFixtureLaunchHash } from './codex-native-owner.mjs';
import { loadGovernorPilot, segmentFixture } from './pilot-recovery-owner.mjs';

const [binary, codeModeHost, governorRoot, version, binaryHash, hostHash] = process.argv.slice(2);
const pins = { binary, codeModeHost, version, binaryHash, hostHash };
const digest = value => createHash('sha256').update(value).digest('hex');
const fromGovernor = file => import(pathToFileURL(path.join(governorRoot, file)).href);
const [governor, { executeOperation }, { inspectPilotSmokeParity },
	{ OpenAICompatibleModelAdapter }, { measurePilotSmokeApi }, { isPilotSmokeApiRoute }] = await Promise.all([
	loadGovernorPilot(governorRoot), fromGovernor('governor.ts'), fromGovernor('governor/pilot-smoke-parity.ts'),
	fromGovernor('adapters/openai-compatible.ts'), fromGovernor('governor/pilot-smoke-measurement.ts'),
	fromGovernor('adapters/pilot-smoke-https.ts'),
]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-smoke-'));
try {
	const scopeId = '2030-01-01-offline-smoke-pair';
	const { apiRoute, model, prompt, outputSchema, reasoningEffort } = probe;
	const smokeModel = 'gpt-6.2-sol-fixture-revision';
	const segment = { ...segmentFixture(), prompt, structuredOutputSchema: outputSchema, reasoningEffort };
	const apiRequest = pilotSmokeApiRequest({ runId: '2030-01-01-offline-smoke-api', operationId: 'smoke-api' });
	const policyPath = path.join(governorRoot, probe.policyPath);
	const options = { stateRoot: path.join(root, 'ledger'), policyPath, localPolicyPath: null, machineLocalPolicyPath: null };
	const measureApi = () => {
		const bytes = fs.readFileSync(policyPath);
		assertPilotSmokePolicy(bytes);
		return measurePilotSmokeApi(bytes, apiRequest, apiRoute);
	};
	const { route, apiReserve, apiInputHash, effectivePolicyHash, policyFileSha256 } = measureApi();
	assert.equal(route.model, model);
	assert.equal(isPilotSmokeApiRoute(route), true);
	const codexReserve = 1200;
	const ledger = governor.ModelUsageLedger.forPilot(options);
	const deadlineAtMs = Date.now() + 20_000;
	const connectFixture = await makeConnectFixture(root, governorRoot, 2);
	const launchConfigHash = nativeFixtureLaunchHash(pins, [], connectFixture, 'matching', false, smokeModel);
	const candidateBindingHash = digest('offline-smoke-no-candidate');
	const codexInputHash = governor.codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash, true);
	const manifest = {
		kind: 'pilot-smoke', schemaVersion: '1.0.0', sources: { engineCommit: 'a'.repeat(40), governorCommit: 'b'.repeat(40) },
		policy: { fileSha256: policyFileSha256, effectivePolicyHash },
		budget: {
			scopeId, deadlineAtMs, ceilingEstimatedMicrousd: apiReserve + codexReserve, acceptEstimatedNotHardBillingCap: true,
		},
		api: { runId: apiRequest.runId, operationId: apiRequest.operationId, inputHash: apiInputHash, reserveEstimatedMicrousd: apiReserve },
		codex: {
			runId: '2030-01-01-offline-smoke-codex', operationId: 'smoke-codex', reserveEstimatedMicrousd: codexReserve,
			inputHash: codexInputHash,
			version, executableSha256: binaryHash, companionSha256: hostHash, launchConfigHash,
		},
	};
	const preview = preparePilotSmokeManifest(manifest, Date.now());
	let apiExchanges = 0;
	const adapter = new OpenAICompatibleModelAdapter(route, {
		env: { OPENAI_API_KEY: 'synthetic-only' },
		rejectRedirects: true,
		fetchImpl: async (url, init) => {
			assert.equal(url, `${route.baseUrl}/chat/completions`);
			assert.equal(init.redirect, 'error');
			const body = JSON.parse(init.body);
			assert.equal(++apiExchanges, 1);
			assert.equal(body.model, model);
			assert.equal(body.reasoning_effort, reasoningEffort);
			assert.equal(body.max_completion_tokens, probe.apiMaxCompletionTokens);
			assert.ok(body.messages.some(({ content }) => content === prompt));
			assert.equal(body.tools, undefined);
			assert.equal(ledger.inspect(scopeId).accounting.heldMicrousd, BigInt(apiReserve));
			return Response.json({
				model: smokeModel, choices: [{ message: { content: '{"summary":"offline smoke"}' } }],
				usage: { prompt_tokens: 120, completion_tokens: 20 },
			}, { headers: { 'x-request-id': 'req_offline_smoke' } });
		},
	});
	const reopen = () => governor.ModelUsageLedger.forPilot(options);
	let egress;
	const result = await runPilotSmokePair({
		manifest, approvedHash: preview.manifestHash,
		measure() {
			const { policyFileSha256, effectivePolicyHash, apiInputHash, apiReserve } = measureApi();
			const launcher = nativeFixtureLaunchHash(pins, [], connectFixture, 'matching', false, smokeModel);
			return {
				policyFileSha256, effectivePolicyHash, launchConfigHash: launcher, apiInputHash, apiReserve,
				codexInputHash: governor.codexPilotInputHash(segment, model, candidateBindingHash, launcher, true),
			};
		},
		register: registration => ledger.register(registration),
		inspect(scope) {
			const { registrationHash, attempts, accounting } = reopen().inspect(scope);
			return {
				registrationHash, ...accounting,
				attempts: attempts.map(({ attemptId, request, modelIdentity }) =>
					({ ...request, attemptId, observedExchanges: modelIdentity?.exchangeCount ?? null })),
			};
		},
		async executeApi({ scopeId, registrationHash }) {
			const apiOptions = {
				...options, adapters: new Map([[apiRoute, adapter]]), pilotApi: { scopeId, registrationHash, routeId: apiRoute },
			};
			await assert.rejects(executeOperation({ ...apiRequest, prompt: `${prompt} changed` }, apiOptions), {
				code: 'ERR_BUDGET_RESERVATION_DENIED',
			});
			assert.deepEqual(ledger.inspect(scopeId).attempts, []);
			const outcome = await executeOperation(apiRequest, apiOptions);
			assert.deepEqual(outcome.output, { summary: 'offline smoke' });
			assert.equal(apiExchanges, 1);
			return outcome.status === 'succeeded';
		},
		async executeCodex({ scopeId, registrationHash, operation }) {
			const [, codex] = preview.registration.members;
			const outcome = await executeNativeFixture({
				pins, governor, ledger, scopeId, admission: { ...codex, ...operation, registrationHash, deadlineAtMs },
				segment, model, candidateBindingHash, launchConfigHash, edits: [], connectFixture, smokeModel, identityFixture: 'matching',
			});
			egress = outcome.egress;
			return outcome.result?.status === 'succeeded';
		},
		compare: binding => inspectPilotSmokeParity({ ...binding, ledger: reopen() }),
	});
	assert.equal(result.status, 'match');
	console.log(JSON.stringify({
		kind: 'offline-smoke-pair', ...result, egress, heldMicrousd: String(reopen().inspect(scopeId).accounting.heldMicrousd),
	}));
} finally {
	fs.rmSync(root, { recursive: true, force: true });
}
