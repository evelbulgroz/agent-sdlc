import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createImplementationGovernor, executeOperation, inspectCodexInstallation } from '@evelbulgroz/model-usage-govenor';
import { FakeModelAdapter } from '@evelbulgroz/model-usage-govenor/adapters/fake';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { enabledFakePolicy, writePolicy } from '@evelbulgroz/model-usage-govenor/test-support';
import { RepositoryModelGovernor } from '../adapters/model-governor.ts';
import { runCli } from '../cli/cli.ts';
import { createNativeCodexWorkspace } from '../cli/native-codex.ts';
import { fixtureCredentialEnv, nativeCodexFixtureProvider } from './native-codex-provider-fixture.mjs';
import { nativeCandidateTest } from './pinned-preflight-fixture.mjs';
import { SILENT_STREAMS } from './shell-driver-support.ts';

const RESERVATION = 25_000;
const TIMEOUT = 90_000;
const PRICING_ROUTE = 'openai-compatible-quality';
const MODEL = 'gpt-5.5-2026-04-23';
export const nativeCodex = process.env.SDLC_TEST_CODEX_INSTALLATION;

export async function prepareNativeCodexRehearsal(t, input, file, scenario) {
	assert.ok(nativeCodex);
	const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
	assert.match(cgroup, /^0::\/user\.slice\/.+\/sdlc-native-rehearsal-[a-z0-9-]+\.service$/u);
	const delegatedRoot = `/sys/fs/cgroup${cgroup.slice(3)}`;
	fs.accessSync(delegatedRoot, fs.constants.W_OK | fs.constants.X_OK);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-native-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const artifactRoot = path.join(root, 'artifacts');
	fs.mkdirSync(artifactRoot, { mode: 0o700 });
	const policy = enabledFakePolicy();
	const qaRoute = 'anthropic-claude-quality';
	const ruledQa = scenario === 'native-codex-qa';
	const restart = scenario === 'native-codex-recovery';
	if (ruledQa) {
		policy.profiles['critic-review'].routeIds = [qaRoute];
		policy.routes.find(route => route.id === qaRoute).enabled = true;
	}
	const meter = policy.routes.find(route => route.id === PRICING_ROUTE);
	assert.ok(meter);
	meter.model = MODEL;
	delete meter.reasoning;
	meter.capabilities = meter.capabilities.filter(capability => capability !== 'reasoning');
	const provider = await nativeCodexFixtureProvider(t, root, MODEL, {
		file, testFile: 'src/a.spec.mjs', testSource: nativeCandidateTest,
	});
	const codex = {
		binary: path.join(nativeCodex, 'codex'), companion: path.join(nativeCodex, 'codex-code-mode-host'),
		ca: provider.ca, artifactRoot, delegatedRoot, credentialEnv: fixtureCredentialEnv, version: '0.178.0',
	};
	const { digest, credentialAvailable } = inspectCodexInstallation(codex);
	assert.equal(credentialAvailable, true);
	const { profile, routeId } = input.capability;
	Object.assign(input.capability, { runtimeDigest: digest, maxCostCeilingMicrousd: RESERVATION });
	input.approval.implementationCostCeilingMicrousd = RESERVATION;
	policy.schemaVersion = '1.1.0';
	policy.segments = {
		accountingMode: 'segmented', instanceMaxSegments: 1, instanceMaxConcurrentSegments: 1,
		profiles: { [profile]: { consumer: 'agent-sdlc', routeId, kind: 'cli-segment', accountingMode: 'estimated-segment-cost',
			enabled: true, pricingApiRouteId: PRICING_ROUTE, runtimeDigest: digest, credentialMode: 'dedicated-api-key',
			maxDurationMs: TIMEOUT, maxBridgeCalls: 4, reservationMicrousd: RESERVATION,
			runMaxSegments: 1, runMaxDurationMs: TIMEOUT, runMaxCostMicrousd: RESERVATION } },
	};
	const common = { stateRoot: path.join(root, 'state'), policyPath: writePolicy(root, policy), codex,
		localPolicyPath: null, machineLocalPolicyPath: null, ledgerWrites: 'readers-upgraded' };
	const assessor = createImplementationGovernor({
		...common, authorizeTask: () => false, authorizeRecovery: () => false, authorizeRun: () => false,
		bridge: { connect: () => assert.fail('unexpected bridge'), revokeAndDrain: () => assert.fail('unexpected drain') },
	});
	const request = { profile, routeId, consumer: 'agent-sdlc' };
	const { policyDigest } = assessor.assessImplementationRoute(request);
	const options = { ...common, rootDir: input.rootDir, signal: new AbortController().signal,
		pnpmDirectory: process.env.SDLC_TEST_PNPM_DISTRIBUTION, expectedPolicyDigest: policyDigest };
	assert.throws(() => createNativeCodexWorkspace({ ...options, expectedPolicyDigest: 'f'.repeat(64) })
		.governor.assessImplementationRoute(request), { code: 'OPERATION_NOT_PERMITTED' });
	const workspace = createNativeCodexWorkspace(options);
	const ledger = new ModelUsageLedger({ stateRoot: common.stateRoot });
	const qaAdapter = new FakeModelAdapter(qaRoute, [{ status: 'succeeded', output: { status: 'PASS', findings: [] },
		usage: { promptTokens: 7, completionTokens: 3, source: 'provider' } }]);
	let corruptQaRead = false;
	let recorded;
	let inspected;
	let recoveries = 0;
	return {
		restart,
		async assertStopped(runId, runtimeOptions) {
			const result = await runCli(['shell', 'watch', '--run', runId], { ...runtimeOptions, streams: SILENT_STREAMS });
			assert.deepEqual(result.result.continuation, { action: 'stop', reason: 'HALTED' });
		},
		...(ruledQa ? { governedQa: {
			execute(raw, authorizeImplementationApi, signal) {
				const governor = new RepositoryModelGovernor({
					execute: executeOperation, executeOptions: { ...common, authorizeImplementationApi, signal,
						adapters: new Map([[qaRoute, qaAdapter]]) },
				});
				return governor.execute(raw);
			},
			readLedger(runId) {
				const value = ledger.readEnvelope(runId);
				if (corruptQaRead) {
					const operation = Object.values(value.operations).find(entry => entry.attribution.phase === 'qa');
					operation.inputHash = 'f'.repeat(64);
				}
				return value;
			},
		}, corruptQaRead() { corruptQaRead = true; } } : {}),
		governor() {
			return {
				registration: workspace.governor,
				createSegment(ports) {
					const governor = workspace.codexCandidateQualification.createGovernor(restart && !recorded
						? { ...ports, bridge: { ...ports.bridge, async revokeAndDrain() { return undefined; } } }
						: ports);
					return {
						async executeTaskSegment(request, signal) {
							recorded = await governor.executeTaskSegment(request, signal);
							assert.equal(recorded.status, restart ? 'held' : 'completed', JSON.stringify({
								status: recorded.status, reason: recorded.reason, identity: recorded.identity,
								quiescent: recorded.quiescent, usage: recorded.usage, fixture: provider.diagnostics(),
							}));
							return recorded;
						},
						async inspectImplementationOperation(ref, id) {
							inspected = await governor.inspectImplementationOperation(ref, id);
							return inspected;
						},
						async recoverImplementationOperation(ref, id) {
							recoveries++;
							return governor.recoverImplementationOperation(ref, id);
						},
					};
				},
			};
		},
		assertPassed() {
			provider.assertPassed();
			assert.equal(qaAdapter.callCount, ruledQa ? 1 : 0);
			assert.ok(recorded && inspected);
			if (restart) {
				assert.equal(recoveries, 1);
				assert.equal(inspected.reason, 'interrupted');
				assert.equal(inspected.quiescent, true);
				assert.equal(inspected.closure.bridge.fenceSequence, 3);
				assert.equal(inspected.financialHoldMicrousd, RESERVATION);
				return;
			}
			const { proposal, ...evidence } = recorded;
			assert.deepEqual(inspected, evidence);
			assert.equal(proposal.kind, 'complete');
			assert.equal(inspected.identity.canonicalVendor, 'openai');
			assert.equal(inspected.identity.model, meter.model);
			assert.equal(inspected.identity.modelCoverage, 'complete');
			assert.equal(inspected.usage.kind, 'complete');
			assert.ok(inspected.usage.estimateMicrousd > 0 && inspected.usage.estimateMicrousd < RESERVATION);
			assert.equal(inspected.financialHoldMicrousd, 0);
			assert.equal(inspected.quiescent, true);
			assert.match(inspected.closure.processDigest, /^[a-f0-9]{64}$/u);
			assert.equal(inspected.closure.bridge.fenceSequence, 3);
		},
	};
}
