import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.ts';
import { runPilotSmokePair } from '../../workflow/pilot-smoke-runner.ts';
import { assertPilotSmokeDispatchPins, preparePilotSmokeManifest } from '../../policy/pilot-smoke-manifest.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(t, policyOverrides = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-smoke-preflight-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	function repository(name, file, contents) {
		const dir = path.join(root, name);
		fs.mkdirSync(dir);
		const git = (...args) => execFileSync('/usr/bin/git', args, {
			cwd: dir, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
		}).trim();
		git('init', '-q');
		const target = path.join(dir, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, contents);
		git('add', '--', file);
		git('-c', 'user.name=Smoke Fixture', '-c', 'user.email=smoke@example.test', 'commit', '-qm', 'Fixture');
		return { dir, commit: git('rev-parse', 'HEAD') };
	}
	const routeId = 'openai-compatible-quality';
	const policy = JSON.stringify({
		profiles: { 'agent-sdlc-default': { consumer: 'agent-sdlc', routeIds: [routeId] } },
		routes: [{
			id: routeId, provider: 'openai-compatible', canonicalVendor: 'openai', model: 'gpt-6.2-sol',
			enabled: true, metered: true, reasoning: { effort: 'low' },
			baseUrl: 'https://api.openai.com/v1', credentialEnv: 'OPENAI_API_KEY',
			capabilities: ['structured-output', 'usage', 'request-id'], ...policyOverrides,
		}],
	});
	const engine = repository('engine', 'engine.ts', 'export {};\n');
	const governor = repository('governor', 'policy/default-policy.json', policy);
	const binary = path.join(root, 'codex');
	const companion = path.join(root, 'codex-code-mode-host');
	for (const executable of [binary, companion]) {
		fs.writeFileSync(executable, `#!/bin/sh\nexit 99 # ${path.basename(executable)}\n`, { mode: 0o700 });
	}
	const file = path.join(root, 'probe.json');
	const manifest = {
		kind: 'pilot-smoke', schemaVersion: '1.0.0',
		sources: { engineCommit: engine.commit, governorCommit: governor.commit },
		policy: { fileSha256: digest(policy), effectivePolicyHash: 'a'.repeat(64) },
		budget: {
			scopeId: '2030-01-01-smoke-pair', deadlineAtMs: Date.now() + 60_000,
			ceilingEstimatedMicrousd: 100_000, acceptEstimatedNotHardBillingCap: true,
		},
		api: { runId: '2030-01-01-smoke-api', operationId: 'probe-api', inputHash: 'c'.repeat(64), reserveEstimatedMicrousd: 10_000 },
		codex: {
			runId: '2030-01-01-smoke-codex', operationId: 'probe-codex', reserveEstimatedMicrousd: 90_000,
			inputHash: 'd'.repeat(64),
			version: '0.178.0', executableSha256: digest(fs.readFileSync(binary)), companionSha256: digest(fs.readFileSync(companion)),
			launchConfigHash: 'b'.repeat(64),
		},
	};
	return {
		root, engine, governor, manifest, file, binary, companion,
		async preflight(input = manifest, ...extra) {
			fs.writeFileSync(file, JSON.stringify(input));
			return runCli([
				'pilot', 'smoke-preflight', '--file', file, '--governor-root', governor.dir, '--codex-binary', binary, '--json', ...extra,
			], { rootDir: engine.dir, env: {} });
		},
	};
}

test('previews committed pins and checks a separately supplied digest without registering or launching', async t => {
	const f = fixture(t);
	const { exitCode, result, human } = await f.preflight();
	assert.equal(exitCode, 0, JSON.stringify(result));
	assert.equal(result.status, 'offline-only');
	assert.equal(result.operatorDigestMatched, false);
	assert.equal(result.dispatchEnabled, false);
	assert.equal(result.registrationCreated, false);
	assert.equal(result.providerOperations, 0);
	assert.equal(result.scoreable, false);
	assert.ok(human.includes(result.manifestHash));
	assert.deepEqual(result.registration.members.map(({ mode, phase }) => [mode, phase]), [['api-call', 'smoke'], ['cli-segment', 'smoke']]);
	const checked = await f.preflight(f.manifest, '--approved-hash', result.manifestHash);
	assert.equal(checked.result.operatorDigestMatched, true);
	assert.equal(checked.result.dispatchEnabled, false);
	assert.deepEqual(checked.result.unverifiedPins, ['providerDestination', 'effectivePolicyHash', 'launchConfigHash', 'codexVersion']);
	const changed = structuredClone(f.manifest);
	changed.codex.operationId = 'different-probe';
	assert.equal((await f.preflight(changed, '--approved-hash', result.manifestHash)).result.error.code, 'AUTHORIZATION_INVALID');
	assert.deepEqual(fs.readdirSync(f.root).sort(), ['codex', 'codex-code-mode-host', 'engine', 'governor', 'probe.json']);
});

test('live smoke refuses missing, wrong and out-of-bounds approval before accessing a checkout', async t => {
	const f = fixture(t);
	const args = ['pilot', 'smoke-run', '--file', f.file, '--json'];
	fs.writeFileSync(f.file, JSON.stringify(f.manifest));
	const missing = await runCli(args);
	assert.equal(missing.result.error.code, 'INVALID_INPUT');
	assert.match(missing.result.error.message, /--approved-hash/);
	const wrong = await runCli([...args, '--approved-hash', 'f'.repeat(64)]);
	assert.equal(wrong.result.error.code, 'AUTHORIZATION_INVALID');
	assert.match(wrong.result.error.message, /digest does not match/);
	f.manifest.codex.reserveEstimatedMicrousd += 1;
	f.manifest.budget.ceilingEstimatedMicrousd += 1;
	fs.writeFileSync(f.file, JSON.stringify(f.manifest));
	const { manifestHash } = preparePilotSmokeManifest(f.manifest, Date.now());
	const widened = await runCli([...args, '--approved-hash', manifestHash]);
	assert.equal(widened.result.error.code, 'AUTHORIZATION_INVALID');
	assert.match(widened.result.error.message, /outside the fixed budget/);
});

test('rejects a correctly hashed committed policy with mismatched effort, insecure scheme, or metering', async t => {
	for (const overrides of [{ reasoning: { effort: 'high' } }, { baseUrl: 'http://example.test/v1' }, { metered: false }]) {
		const f = fixture(t, overrides);
		const { result } = await f.preflight();
		assert.match(result.error.message, /expected metered smoke API route/);
	}
});

test('dispatch pin checks require a matched digest and current observations for both operations', t => {
	const { manifest } = fixture(t);
	const now = Date.now();
	const preview = preparePilotSmokeManifest(manifest, now);
	const observed = {
		policyFileSha256: manifest.policy.fileSha256,
		effectivePolicyHash: manifest.policy.effectivePolicyHash, launchConfigHash: manifest.codex.launchConfigHash,
		apiInputHash: manifest.api.inputHash, codexInputHash: manifest.codex.inputHash, apiReserve: manifest.api.reserveEstimatedMicrousd,
	};
	assert.doesNotThrow(() => assertPilotSmokeDispatchPins(manifest, preview.manifestHash, observed, now));
	const denied = { code: 'AUTHORIZATION_INVALID' };
	assert.throws(() => assertPilotSmokeDispatchPins(manifest, undefined, observed, now), denied);
	assert.throws(() => assertPilotSmokeDispatchPins(manifest, preview.manifestHash, observed, manifest.budget.deadlineAtMs), denied);
	for (const key of Object.keys(observed)) {
		assert.throws(() => assertPilotSmokeDispatchPins(manifest, preview.manifestHash, {
			...observed, [key]: key === 'apiReserve' ? 9 : 'e'.repeat(64),
		}, now), denied);
	}
	manifest.codex.reserveEstimatedMicrousd++;
	manifest.budget.ceilingEstimatedMicrousd++;
	assert.throws(() => assertPilotSmokeDispatchPins(manifest, preview.manifestHash, observed, now), denied);
});

test('smoke runner stops before Codex on missing evidence or pin drift and never resumes an attempted scope', async t => {
	const { manifest } = fixture(t);
	const { manifestHash, registrationHash, registration } = preparePilotSmokeManifest(manifest, Date.now());
	const pins = {
		policyFileSha256: manifest.policy.fileSha256,
		effectivePolicyHash: manifest.policy.effectivePolicyHash, launchConfigHash: manifest.codex.launchConfigHash,
		apiInputHash: manifest.api.inputHash, codexInputHash: manifest.codex.inputHash, apiReserve: manifest.api.reserveEstimatedMicrousd,
	};
	for (const scenario of ['missing-evidence', 'pin-drift', 'already-attempted']) {
		const row = { ...registration.smokeOperations[0], attemptId: 'attempt-api', observedExchanges: null };
		const attempts = scenario === 'already-attempted' ? [row] : [];
		let measurements = 0;
		let apiCalls = 0;
		const result = runPilotSmokePair({
			manifest, approvedHash: manifestHash,
			measure: () => ++measurements > 1 ? { ...pins, launchConfigHash: 'e'.repeat(64) } : pins,
			register: () => registrationHash,
			inspect: () => ({ registrationHash, attempts, heldMicrousd: 0n, reservedMicrousd: 0n, blockedByOverrun: false }),
			executeApi: async () => {
				apiCalls++;
				attempts.push({ ...row, observedExchanges: scenario === 'pin-drift' ? 1 : null });
				return true;
			},
			executeCodex: async () => assert.fail('unexpected Codex dispatch'),
			compare: () => assert.fail('unexpected parity classification'),
		});
		if (scenario === 'missing-evidence') {
			assert.equal((await result).arm, 'api');
		} else {
			await assert.rejects(result, { code: scenario === 'pin-drift' ? 'AUTHORIZATION_INVALID' : 'OPERATION_NOT_PERMITTED' });
		}
		assert.equal(apiCalls, scenario === 'already-attempted' ? 0 : 1);
	}
});

test('rejects empty or widened scope, unacknowledged billing risk, ceilings with headroom, and expired approval', async t => {
	const f = fixture(t);
	for (const input of [null, {}, ...[
		m => { m.reviewRoutes = []; },
		m => { m.api.runId = m.codex.runId; },
		m => { delete m.budget.acceptEstimatedNotHardBillingCap; },
		m => { m.budget.ceilingEstimatedMicrousd++; },
	].map(change => { const m = structuredClone(f.manifest); change(m); return m; })]) {
		assert.equal((await f.preflight(input)).result.error.code, 'INVALID_CONTRACT');
	}
	f.manifest.budget.deadlineAtMs = Date.now();
	assert.equal((await f.preflight()).result.error.code, 'AUTHORIZATION_INVALID');
});

test('fails closed on dirty source, committed policy mismatch, executable drift, and a symlinked launcher', async t => {
	const f = fixture(t);
	const changed = structuredClone(f.manifest);
	changed.policy.fileSha256 = 'c'.repeat(64);
	assert.match((await f.preflight(changed)).result.error.message, /approved regular blob/);
	fs.appendFileSync(f.companion, '# drift\n');
	assert.match((await f.preflight()).result.error.message, /companion executable/);
	fs.truncateSync(f.companion, fs.statSync(f.companion).size - '# drift\n'.length);
	fs.renameSync(f.binary, `${f.binary}.real`);
	fs.symlinkSync(`${f.binary}.real`, f.binary);
	assert.match((await f.preflight()).result.error.message, /Codex executable/);
	fs.writeFileSync(path.join(f.engine.dir, 'dirty'), 'unexpected source');
	assert.match((await f.preflight()).result.error.message, /clean engine checkout/);
});
