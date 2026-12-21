import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { ArtifactStore } from '../../persistence/artifacts.ts';
import { sha256 } from '../../policy/contracts/primitives.ts';
import { RoleRegistry } from '../../roles/role-registry.ts';
import { runSignedPnpmPilotPair } from '../../workflow/pilot-pnpm-runtime.ts';
import { projectPilotTaskReceipt } from '../../workflow/pilot-task-receipt.ts';
import { makeFixedPnpmFixture } from './fixtures/pilot-fixed-pnpm-inputs.mjs';
import { makeConnectFixture } from './fixtures/codex-connect-fixture.mjs';
import { executeNativeFixture, nativeFixtureLaunchHash } from './fixtures/codex-native-owner.mjs';
import { responsesFixtureTurnCount } from './fixtures/codex-responses-fixture.mjs';
import { loadGovernorPilot } from './fixtures/pilot-recovery-owner.mjs';
import { exportSyntheticSupportCase } from './fixtures/pilot-support-export.mjs';

const pnpmRoot = process.env.AGENT_SDLC_FIXTURE_PNPM_9_ROOT;
const governorRoot = process.env.AGENT_SDLC_FIXTURE_GOVERNOR_ROOT;
const settings = { skip: !(pnpmRoot && governorRoot) && 'requires pinned pnpm 9, Bubblewrap and the governor checkout', timeout: 240_000 };
const nativeSettings = { ...settings, skip: settings.skip || !process.env.AGENT_SDLC_FIXTURE_PREPARED_NATIVE };
const tool = (toolName, parameters) => ({ kind: 'tool_call', toolName, parameters });

async function prepareNativeFixture(root) {
	const { AGENT_SDLC_FIXTURE_CODEX_BINARY: binary, AGENT_SDLC_FIXTURE_CODEX_SHA256: binaryHash,
		AGENT_SDLC_FIXTURE_CODEX_HOST_SHA256: hostHash, AGENT_SDLC_FIXTURE_CODEX_VERSION: version } = process.env;
	assert.ok(binary && path.isAbsolute(binary));
	assert.match(version, /^\d+\.\d+\.\d+$/u);
	const codeModeHost = path.join(path.dirname(binary), 'codex-code-mode-host');
	await Promise.all([[binary, binaryHash], [codeModeHost, hostHash]].map(async ([file, expected]) => {
		const hash = createHash('sha256');
		for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
		assert.equal(hash.digest('hex'), expected, `Unexpected executable bytes: ${file}`);
	}));
	const pins = { binary, binaryHash, hostHash, version, codeModeHost };
	const [governor, connectFixture] = await Promise.all([
		loadGovernorPilot(governorRoot), makeConnectFixture(root, governorRoot, responsesFixtureTurnCount(2, true)),
	]);
	return { pins, connectFixture, governor, launchConfigHash: nativeFixtureLaunchHash(pins, [], connectFixture, 'matching', true) };
}

async function bridgeCall(bridge, name, args) {
	const response = await fetch(bridge.url, { method: 'POST', signal: AbortSignal.timeout(120_000),
		headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
	assert.equal(response.status, 200);
	const reply = await response.json();
	assert.equal(reply.result.isError, undefined, JSON.stringify(reply));
	return JSON.parse(reply.result.content[0].text);
}

async function execute(t, order, incident = undefined, prepareNative = undefined) {
	const fixture = await makeFixedPnpmFixture(t, pnpmRoot, order, prepareNative);
	const { rootDir, options, activation, policy, tasks, native } = fixture;
	const { engineCommit, governorCommit, codexCompanionSha256 } = options.input.pins;
	const { scopeId, registrationHash, deadlineAtMs } = activation.budget;
	const { ModelUsageLedger } = await import(pathToFileURL(path.join(governorRoot, 'ledger/ledger.ts')).href);
	const stateRoot = path.join(rootDir, 'ledger');
	const ledger = ModelUsageLedger.forPilot({ stateRoot });
	const artifactDir = path.join(rootDir, 'artifacts');
	const artifactStore = new ArtifactStore({ artifactsDir: artifactDir, runtimeStore: { registerArtifact() {} } });
	const handoffDirectory = fs.mkdtempSync('/tmp/sdlc-handoff-qualification-');
	t.after(() => fs.rmSync(handoffDirectory, { recursive: true, force: true }));
	const counters = new Map();
	const calls = [];
	let generation = 0;
	const { input, approvedHash, now: _clock, ...runtime } = options;
	const { publicKey, privateKey } = generateKeyPairSync('ed25519');
	const publicKeyPath = path.join(rootDir, 'operator.pem');
	fs.writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o600, flag: 'wx' });
	const publicKeySpkiSha256 = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
	const operatorSignature = sign(null, Buffer.from(`agent-sdlc/pilot-task-approval/v1\n${approvedHash}\n`, 'ascii'), privateKey).toString('hex');
	const launcher = {
		...runtime, operatorTrust: { publicKeyPath, publicKeySpkiSha256 }, roleRegistry: new RoleRegistry(), artifactStore, handoffDirectory,
	};
	const report = await runSignedPnpmPilotPair({ input, operatorSignature }, launcher, async ({ policyPath, pins }) => {
		assert.equal(sha256(fs.readFileSync(policyPath, 'utf8')), policy);
		assert.equal(pins.hostVerificationHash, options.input.pins.hostVerificationHash);
		return {
			measureSources: async () => ({ engineCommit, governorCommit }),
			owner: {
				stateRoot, register: ledger.register.bind(ledger), inspect: ledger.inspect.bind(ledger),
				measure: async () => ({ pins: { policyFileSha256: policy, effectivePolicyHash: activation.policy.effectivePolicyHash,
					codexExecutableSha256: activation.codex.executableSha256, codexLaunchConfigHash: activation.codex.launchConfigHash,
					codexVersion: activation.codex.version, codexCompanionSha256 } }),
				async bind(binding) {
					assert.equal(binding.registrationHash, registrationHash);
					return {
						async assessApi() {},
						async executeApi(request) {
							const phase = request.attribution.phase;
							const route = phase === 'qa' ? activation.reviewRoutes[0] : activation.api;
							const operation = reserve(request.runId, request.operationId, 'api-call', phase, route, 100);
							settle(operation, route.model, 10);
							let output;
							if (phase === 'qa') {
								assert.ok(tasks.every(({ caseId }) => request.prompt.includes(`@case ${caseId}`)));
								output = { status: 'PASS', findings: [] };
							} else {
								const task = tasks.find(({ taskId }) => request.prompt.includes(`Task: ${taskId}\n`));
								assert.ok(task, 'initial API prompt must identify the approved stage');
								const actions = [...task.edits.map(edit => tool('propose_edit', edit)),
									tool('run_check', { candidateRevision: task.edits.length }), { kind: 'complete', summary: 'Fixture stage complete.' }];
								const next = counters.get(task.taskId) ?? 0;
								if (next === 0) calls.push(`api:${task.taskId}`);
								counters.set(task.taskId, next + 1);
								assert.ok(actions[next], 'script must not retry a stage');
								output = { action: actions[next] };
							}
							return { schemaVersion: '1.0.0', status: 'succeeded', output, operationId: request.operationId,
								route: { ...route, provider: route.vendor, canonicalVendor: route.vendor } };
						},
						async executeCodex({ taskId, estimatedMicrousd, openBridge, segment, candidateBindingHash }) {
							calls.push(`codex:${taskId}`);
							if (incident === 'interruption') throw new Error('redacted scripted interruption');
							const route = activation.codex;
							const task = tasks.find(row => row.taskId === taskId);
							if (native) {
								const { pins, connectFixture, governor, launchConfigHash } = native;
								const expectPreparationFailure = incident === 'preparation';
								const outcome = await executeNativeFixture({
									pins, connectFixture, governor, launchConfigHash, ledger, scopeId, segment, candidateBindingHash,
									model: route.model, identityFixture: 'matching', readablePaths: activation.readablePaths,
									expectPreparationFailure, openBridge: expectPreparationFailure ? async () => {
										throw new Error('scripted bridge preparation failure');
									} : openBridge,
									edits: task.edits.map(edit => ({ path: edit.path, before: task.baseline[edit.path], after: edit.change.content })),
									admission: { runId: route.runId, routeId: route.routeId, profile: route.profile, mode: 'cli-segment',
										phase: 'implementation', registrationHash, deadlineAtMs, estimatedMicrousd, operationId: `task:${taskId}`,
										inputHash: governor.codexPilotInputHash(segment, route.model, candidateBindingHash, launchConfigHash, true) },
								});
								if (expectPreparationFailure) return outcome;
								assert.equal(outcome.egress.closedBeforeSettlement, true);
								return { status: 'finished', result: outcome.result };
							}
							const operation = reserve(route.runId, `task:${taskId}`, 'cli-segment', 'implementation', route, estimatedMicrousd);
							if (incident === 'held') {
								ledger.settleQuiescent(scopeId, operation.lease, operation.launchHash, sha256('fixture fence'), { kind: 'missing' });
								return { status: 'blocked' };
							}
							if (incident === 'overrun') {
								settle(operation, undefined, estimatedMicrousd + 1);
								return { status: 'blocked' };
							}
							const bridge = await openBridge(operation.lease.attemptId, segment.signal);
							try {
								for (const edit of task.edits) await bridgeCall(bridge, 'propose_edit', edit);
								const check = await bridgeCall(bridge, 'run_check', { candidateRevision: task.edits.length });
								assert.equal(check.exitCode, 0, JSON.stringify(check));
								settle(operation, route.model, 25, await bridge.fence());
							} finally {
								await bridge.close();
							}
							return { status: 'finished', result: { status: 'succeeded' } };
						},
					};
				},
			},
		};
	});

	function reserve(runId, operationId, mode, phase, { routeId, profile }, estimatedMicrousd) {
		const lease = ledger.reserve(scopeId, { runId, operationId, mode, phase, routeId, profile, estimatedMicrousd,
			registrationHash, deadlineAtMs, inputHash: sha256(operationId) });
		assert.ok(lease.ownerToken);
		const launchHash = ledger.beginLaunch(scopeId, lease, mode === 'api-call' ? { kind: mode } : {
			kind: mode, bootId: '3ea23ed2-874b-4157-a8c0-90906ba4453d', cgroupPath: `fixture/${++generation}`,
			device: '1', inode: String(generation),
		});
		if (mode === 'cli-segment') ledger.recordProcess(scopeId, lease, { pid: 1, startTicks: '1' });
		return { lease, launchHash };
	}
	function settle({ lease, launchHash }, model, amount, evidence = sha256('fixture fence')) {
		ledger.settleQuiescent(scopeId, lease, launchHash, evidence, { kind: 'complete', estimatedMicrousd: amount },
			model ? { model, exchangeCount: 1, transcriptHash: sha256(['fixture', lease.attemptId]) } : undefined);
	}

	const receipt = JSON.parse(fs.readFileSync(path.join(artifactDir, `${report.receiptHash}.json`), 'utf8'));
	const projection = projectPilotTaskReceipt({ receipt, receiptHash: report.receiptHash, approvedGrantHash: options.approvedHash, manifest: activation });
	const provenanceBytes = fs.readFileSync(path.join(artifactDir, `${report.executionProvenanceHash}.json`));
	assert.equal(createHash('sha256').update(provenanceBytes).digest('hex'), report.executionProvenanceHash);
	const provenance = JSON.parse(provenanceBytes);
	assert.equal(provenance.kind, 'pilot-task-execution-provenance');
	assert.equal(provenance.mode, 'offline-qualification');
	assert.equal(provenance.receiptHash, report.receiptHash);
	assert.equal(provenance.bundleHash, report.candidateHandoff.bundleHash ?? null);
	assert.deepEqual(provenance.planFreezeReceipts, report.planFreezeReceipts);
	assert.deepEqual(provenance.modelAccountReceipts, {});
	assert.deepEqual(provenance.packageIsolationReceipts, report.packageIsolationReceipts);
	assert.deepEqual(provenance.implementationIsolationReceipts, report.implementationIsolationReceipts);
	for (const [arm, hash] of Object.entries(report.planFreezeReceipts)) {
		const bytes = fs.readFileSync(path.join(artifactDir, `${hash}.json`));
		assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
		const freeze = JSON.parse(bytes);
		assert.equal(freeze.kind, 'pilot-plan-freeze-attestation');
		assert.equal(freeze.arm, arm);
		assert.equal(freeze.runId, activation[arm].runId);
		assert.equal(freeze.comparisonTaskPlanHash, activation.planning.expectedTaskPlanHash);
		const first = projection.budget.operations.find(op => op.runId === freeze.runId)?.startedAtMs;
		if (first != null) assert.ok(freeze.frozenAtMs <= first);
	}
	if (report.status === 'completed') {
		assert.deepEqual(Object.keys(report.planFreezeReceipts), order);
		assert.deepEqual(Object.keys(report.packageIsolationReceipts), order);
		assert.deepEqual(Object.keys(report.implementationIsolationReceipts), order);
		for (const arm of projection.arms) {
			const hash = report.packageIsolationReceipts[arm.arm];
			const bytes = fs.readFileSync(path.join(artifactDir, `${hash}.json`));
			assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
			const isolation = JSON.parse(bytes);
			assert.equal(isolation.profile, 'audited-pnpm-mounts-v1');
			assert.equal(isolation.runId, arm.runId);
			assert.equal(isolation.candidateDigest, arm.review.candidateDigest);
			assert.equal(isolation.verificationRuntimeHash, options.input.pins.hostVerificationHash);
			const implementationHash = report.implementationIsolationReceipts[arm.arm];
			const implementationBytes = fs.readFileSync(path.join(artifactDir, `${implementationHash}.json`));
			assert.equal(createHash('sha256').update(implementationBytes).digest('hex'), implementationHash);
			const implementation = JSON.parse(implementationBytes);
			assert.equal(implementation.candidateDigest, arm.review.candidateDigest);
			assert.deepEqual(implementation.fences.map(fence => fence.taskId), tasks.map(task => task.taskId));
			assert.doesNotMatch(implementationBytes.toString(), /\/tmp\//u);
		}
		assert.equal(report.candidateHandoff.status, 'retained');
		const bundlePath = path.join(handoffDirectory, `${report.candidateHandoff.bundleHash}.json`);
		const bytes = fs.readFileSync(bundlePath);
		assert.equal(fs.statSync(bundlePath).mode & 0o777, 0o600);
		assert.equal(createHash('sha256').update(bytes).digest('hex'), report.candidateHandoff.bundleHash);
		const bundle = JSON.parse(bytes);
		assert.equal(bundle.receiptHash, report.receiptHash);
		assert.deepEqual(bundle.arms.map(arm => arm.arm), order);
		for (const [index, arm] of bundle.arms.entries()) {
			assert.equal(arm.candidateDigest, projection.arms[index].review.candidateDigest);
			assert.deepEqual(arm.files, tasks.flatMap(task => task.edits.map(edit => ({ path: edit.path, content: edit.change.content })))
				.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		}
	} else {
		assert.equal(report.candidateHandoff.status, 'no-qa-passed-candidate');
		assert.deepEqual(fs.readdirSync(handoffDirectory), []);
	}
	if (native && (!incident || incident === 'preparation')) {
		exportSyntheticSupportCase({
			name: incident ? 'preparation-halt' : `${order[0]}-first`, fixture, report, artifactDir, handoffDirectory,
		});
	}
	return { report, projection, calls };
}

for (const order of [['api', 'codex'], ['codex', 'api']]) {
	test(`fixed package pair produces a real package receipt in ${order[0]}-first scripted qualification`, settings, async t => {
		assertCompleted(await execute(t, order), order);
	});
	test(`fixed package pair uses native Codex on the prepared bridge in ${order[0]}-first order`, nativeSettings, async t => {
		const result = await execute(t, order, undefined, prepareNativeFixture);
		assertCompleted(result, order);
		const segments = result.projection.budget.operations.filter(operation => operation.mode === 'cli-segment');
		assert.equal(segments.length, 2);
		assert.ok(segments.every(operation => operation.modelObservation?.model === 'gpt-6.2-sol'));
	});
}

test('native preparation failure records no execution and stops the pair', nativeSettings, async t => {
	const { report, projection, calls } = await execute(t, ['codex', 'api'], 'preparation', prepareNativeFixture);
	assert.deepEqual(calls, ['codex:label']);
	assert.equal(report.status, 'blocked');
	assert.equal(projection.arms[1], null);
	assert.deepEqual(Object.keys(report.planFreezeReceipts), ['codex']);
	assert.deepEqual(report.packageIsolationReceipts, {});
	assert.deepEqual(report.implementationIsolationReceipts, {});
	assert.equal(projection.budget.heldMicrousd, 0);
	assert.equal(projection.budget.operations.length, 1);
	assert.equal(projection.budget.operations[0].usageCompleteness, 'proven-no-execution');
});

function assertCompleted({ report, projection, calls }, order) {
	assert.equal(report.status, 'completed', JSON.stringify(report));
	assert.deepEqual(calls, order.flatMap(arm => [`${arm}:label`, `${arm}:count`]));
	for (const arm of projection.arms) {
		assert.equal(arm.terminal.state, 'qa-passed');
		assert.deepEqual(arm.review.packageEvidence.caseIds, ['AC-01.1', 'AC-02.1']);
	}
	assert.equal(projection.arms[0].review.candidateDigest, projection.arms[1].review.candidateDigest);
	assert.equal(projection.budget.heldMicrousd, 0);
	assert.equal(projection.scoreable, false);
}

for (const incident of ['interruption', 'overrun', 'held']) {
	test(`prepared qualification preserves ${incident} and does not start the other arm`, settings, async t => {
		const { report, projection, calls } = await execute(t, ['codex', 'api'], incident);
		assert.deepEqual(calls, ['codex:label']);
		assert.equal(report.status, 'blocked');
		assert.equal(projection.arms[1], null);
		assert.equal(projection.pairHalt.reason, incident === 'interruption' ? 'execution-interrupted' : 'implementation-accounting');
		assert.equal(projection.budget.blockedByOverrun, incident === 'overrun');
		assert.equal(projection.budget.heldMicrousd, incident === 'held' ? 500 : 0);
	});
}
