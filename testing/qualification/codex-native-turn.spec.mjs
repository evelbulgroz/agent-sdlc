import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const binary = process.env.AGENT_SDLC_FIXTURE_CODEX_BINARY;
const governor = process.env.AGENT_SDLC_FIXTURE_GOVERNOR_ROOT;

async function assertPinnedExecutable(file, expected) {
	assert.match(expected, /^[a-f0-9]{64}$/);
	assert.equal(fs.lstatSync(file).isFile(), true);
	const hash = createHash('sha256');
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
	assert.equal(hash.digest('hex'), expected);
}

const optIn = {
	skip: !process.env.AGENT_SDLC_FIXTURE_CODEX_HOST_SHA256 && 'requires a pinned native Codex and code-mode host, governor sources, and Bubblewrap',
	timeout: 55_000,
};

async function runDelegated(ownerFile, ...options) {
	assert.ok(binary && path.isAbsolute(binary));
	assert.ok(governor && path.isAbsolute(governor));
	const codeModeHost = path.join(path.dirname(binary), 'codex-code-mode-host');
	await Promise.all([
		assertPinnedExecutable(binary, process.env.AGENT_SDLC_FIXTURE_CODEX_SHA256),
		assertPinnedExecutable(codeModeHost, process.env.AGENT_SDLC_FIXTURE_CODEX_HOST_SHA256),
	]);
	assert.match(process.env.AGENT_SDLC_FIXTURE_CODEX_VERSION, /^\d+\.\d+\.\d+$/);
	const owner = fileURLToPath(new URL(`./fixtures/${ownerFile}`, import.meta.url));
	const output = execFileSync('/usr/bin/systemd-run', [
		'--user', '--wait', '--pipe', '--collect', '--quiet', `--unit=agent-sdlc-native-turn-${process.pid}`,
		'--property=Delegate=yes', '--property=RuntimeMaxSec=45s',
		'--property=UnsetEnvironment=OPENAI_API_KEY CODEX_API_KEY',
		`--working-directory=${fileURLToPath(new URL('../..', import.meta.url))}`,
		'--', process.execPath, owner, binary, codeModeHost, governor, process.env.AGENT_SDLC_FIXTURE_CODEX_VERSION,
		process.env.AGENT_SDLC_FIXTURE_CODEX_SHA256, process.env.AGENT_SDLC_FIXTURE_CODEX_HOST_SHA256, ...options,
	], {
		encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 50_000,
	});
	return JSON.parse(output);
}

test('governed native Codex settles a Responses and MCP turn on isolated loopback', optIn, async () => {
	const receipt = await runDelegated('codex-native-owner.mjs');
	assert.equal(receipt.verification.status, 'verified', JSON.stringify(receipt.verification));
	assert.equal(receipt.verification.candidateRevision, 1);
	assert.deepEqual(receipt.denials, ['shell', 'approval', 'ambient-mcp', 'direct-edit']);
	assert.deepEqual(receipt.usage, {
		inputTokens: 960, cachedInputTokens: 160, cacheWriteInputTokens: 0, outputTokens: 160, reasoningOutputTokens: 24,
	});
	assert.equal(receipt.usageCompleteness, 'complete');
	assert.equal(receipt.settlement.estimatedMicrousd, '1120');
	assert.equal(receipt.settlement.attempts, 1);
	assert.match(receipt.settlement.quiescenceHash, /^[a-f0-9]{64}$/);
	console.log(JSON.stringify(receipt));
});

test('governed native Codex uses strict CONNECT for provider TLS and a separate scoped bridge', optIn, async () => {
	const receipt = await runDelegated('codex-native-owner.mjs', 'connect');
	assert.equal(receipt.verification.status, 'verified');
	assert.equal(receipt.verification.candidateRevision, 1);
	assert.deepEqual(receipt.denials, ['shell', 'approval', 'ambient-mcp', 'direct-edit']);
	assert.equal(receipt.egress.kind, 'offline-connect');
	assert.ok(receipt.egress.openedTunnels > 0);
	assert.equal(receipt.egress.closedBeforeSettlement, true);
	assert.equal(receipt.usageCompleteness, 'complete');
	assert.equal(receipt.settlement.estimatedMicrousd, '1120');
	assert.equal(receipt.settlement.attempts, 1);
	assert.match(receipt.settlement.quiescenceHash, /^[a-f0-9]{64}$/u);
	assert.doesNotMatch(JSON.stringify(receipt), /synthetic-only|synthetic-parent-only/u);
});

test('production API loop and native Codex exercise the same offline tools on dependent tasks', optIn, async () => {
	const requireIdentity = process.env.AGENT_SDLC_FIXTURE_CODEX_MODEL_IDENTITY === '1';
	const receipt = await runDelegated('pilot-tool-parity-owner.mjs', ...(requireIdentity ? ['identity'] : []));
	assert.equal(receipt.scoreable, false);
	assert.equal(receipt.heldMicrousd, '0');
	assert.equal(receipt.apiCalls, 10);
	assert.equal(receipt.codexSegments, 2);
	assert.deepEqual(receipt.stageResults.map(({ arm, taskId, edits, checks }) => [arm, taskId, edits, checks]), [
		['api', 'legacy', 1, 1], ['api', 'wiring', 1, 1],
		['codex', 'legacy', 1, 1], ['codex', 'wiring', 1, 1],
	]);
	const [apiLegacy, apiWiring, codexLegacy, codexWiring] = receipt.stageResults;
	assert.equal(apiLegacy.digest, codexLegacy.digest);
	assert.equal(apiWiring.digest, codexWiring.digest);
	assert.notEqual(apiLegacy.digest, apiWiring.digest);
	if (requireIdentity) {
		for (const { taskSandboxHash } of [codexLegacy, codexWiring]) assert.match(taskSandboxHash, /^[a-f0-9]{64}$/u);
		const parity = receipt.implementationParity;
		assert.equal(parity.status, 'match');
		assert.equal(parity.api.length, 10);
		assert.deepEqual(parity.codex.map(row => row.operationId), ['parity-legacy', 'parity-wiring']);
		const observations = [...parity.api, ...parity.codex];
		assert.equal(new Set(observations.map(row => row.receiptHash)).size, 12);
		assert.ok(observations.every(row => row.model === 'gpt-6.2-sol'));
		assert.ok(parity.api.every(row => row.exchangeCount === 1));
		assert.ok(parity.codex.every(row => row.exchangeCount > 1));
		assert.doesNotMatch(JSON.stringify(parity), /synthetic-implementation/u);
		assert.deepEqual(receipt.reviews.map(({ arm, vendor, synthetic }) => [arm, vendor, synthetic]),
			[['api', 'xai', true], ['codex', 'xai', true]]);
		assert.equal(receipt.reviews[0].artifactHash, receipt.reviews[1].artifactHash);
		assert.ok(receipt.reviews.every(row => !observations.some(op => op.operationId === row.operationId)));
	}
});

for (const scenario of ['matching', 'missing', 'conflict']) {
	test(`governed offline model identity: ${scenario}`, {
		...optIn, skip: optIn.skip || process.env.AGENT_SDLC_FIXTURE_CODEX_MODEL_IDENTITY !== '1',
	}, async () => {
		const receipt = await runDelegated('codex-native-owner.mjs', 'connect', scenario);
		assert.equal(receipt.kind, 'offline-governed-model-identity');
		assert.equal(receipt.scenario, scenario);
		assert.equal(receipt.scoreable, false);
		assert.equal(receipt.heldMicrousd, '0');
		assert.equal(receipt.estimatedMicrousd, '1120');
		assert.equal(receipt.egress.closedBeforeSettlement, true);
		if (scenario === 'matching') {
			assert.equal(receipt.modelIdentity.model, 'gpt-6.2-sol');
			assert.equal(receipt.modelIdentity.exchangeCount, 8);
			assert.match(receipt.modelIdentity.bindingHash, /^[a-f0-9]{64}$/u);
			assert.match(receipt.modelIdentity.transcriptHash, /^[a-f0-9]{64}$/u);
		} else {
			assert.equal(receipt.modelIdentity, null);
		}
		assert.doesNotMatch(JSON.stringify(receipt), /synthetic-only|resp_\d+|Updated the fixture note/u);
		console.log(JSON.stringify(receipt));
	});
}

test('a no-bridge offline smoke pair matches identities on the two settled operations', {
	...optIn, skip: optIn.skip || process.env.AGENT_SDLC_FIXTURE_CODEX_MODEL_IDENTITY !== '1',
}, async () => {
	const receipt = await runDelegated('pilot-smoke-owner.mjs');
	assert.equal(receipt.kind, 'offline-smoke-pair');
	assert.equal(receipt.scoreable, false);
	assert.equal(receipt.heldMicrousd, '0');
	assert.equal(receipt.egress.closedBeforeSettlement, true);
	assert.equal(receipt.parity.status, 'match');
	for (const arm of ['api', 'codex']) {
		assert.equal(receipt.parity[arm].operationId, `smoke-${arm}`);
		assert.equal(receipt.parity[arm].model, 'gpt-6.2-sol-fixture-revision');
		assert.equal(receipt.parity[arm].exchangeCount, 1);
	}
	assert.doesNotMatch(JSON.stringify(receipt), /synthetic-only|req_offline_smoke/u);
});

test('offline activation drives both approved arms through governed implementation, QA, and graph delivery', optIn, async () => {
	const outcome = await runDelegated('pilot-activation-owner.mjs');
	assert.equal(outcome.kind, 'offline-activation-rehearsal');
	assert.equal(outcome.scoreable, false);
	const [api, codex] = outcome.arms;
	assert.equal(outcome.arms.length, 2);
	assert.notEqual(api.runId, codex.runId);
	for (const arm of outcome.arms) {
		assert.equal(arm.state, 'READY_FOR_GIT_APPROVAL');
		assert.deepEqual(arm.evidence.passedCaseIds, ['AC-01.1']);
		assert.match(arm.evidence.preflightBindingHash, /^[a-f0-9]{64}$/u);
		assert.deepEqual(arm.qa.map(({ checkpoint, reviewerVendor }) => [checkpoint, reviewerVendor]),
			[['slice', 'xai'], ['final', 'xai']]);
	}
	assert.equal(api.treeSha, codex.treeSha);
	assert.equal(outcome.operations.length, 6);
	assert.equal(outcome.budget.confirmedBilledMicrousd, null);
	assert.equal(outcome.budget.heldMicrousd, '0');
	assert.equal(outcome.budget.reservedMicrousd, '0');
	assert.equal(outcome.operations.filter(({ usageAccountingSource }) => usageAccountingSource === 'codex-turn-usage').length, 1);
	assert.match(outcome.manifestHash, /^[a-f0-9]{64}$/u);
	const json = JSON.stringify(outcome);
	assert.doesNotMatch(json, /synthetic-parent-only|sdlc-real-graph-|Updated the fixture note|pilot-note\.mjs/u);
	console.log(json);
});
