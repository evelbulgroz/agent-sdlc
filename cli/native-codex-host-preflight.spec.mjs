import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { implementationRouteFixture, makeTempDir, writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { createNativeCodexCli, createNativeCodexWorkspace } from './native-codex.ts';

const digest = 'a'.repeat(64);
const secret = 'sekret88';

function options(rootDir, signal = new AbortController().signal) {
	return {
		rootDir, stateRoot: path.join(rootDir, 'state'), policyPath: path.join(rootDir, 'policy.json'),
		expectedPolicyDigest: digest, ledgerWrites: 'readers-upgraded', signal,
		codex: {
			binary: path.join(rootDir, 'codex'), companion: path.join(rootDir, 'host'), ca: path.join(rootDir, 'ca'),
			artifactRoot: path.join(rootDir, 'artifacts'), delegatedRoot: path.join(rootDir, 'cgroup'),
			credentialEnv: 'CODEX_FIXTURE_KEY', version: '0.178.0',
		},
	};
}

function workspace(t, configure) {
	const rootDir = makeTempDir('native-host-preflight');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	configure?.(rootDir);
	return { rootDir, built: createNativeCodexWorkspace(options(rootDir)) };
}

function portKeys(built) {
	return Object.keys(built.codexCandidateQualification).sort();
}

function writeRoutes(rootDir, routes) {
	writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes },
	});
}

test('a route without hostPreflight keeps the previous ports', t => {
	const bare = workspace(t);
	const plain = workspace(t, rootDir => writeRoutes(rootDir, [implementationRouteFixture()]));
	const broken = workspace(t, rootDir => {
		fs.mkdirSync(path.join(rootDir, '.agents'), { recursive: true });
		fs.writeFileSync(path.join(rootDir, '.agents', 'sdlc-host.json'), '{');
	});
	assert.equal(Object.hasOwn(bare.built.codexCandidateQualification, 'hostCommand'), false);
	assert.deepEqual(portKeys(plain.built), portKeys(bare.built));
	assert.deepEqual(portKeys(broken.built), portKeys(bare.built));
});

test('an opted-in route rejects the credential and keeps its value out of the port', async t => {
	process.env.CODEX_FIXTURE_KEY = secret;
	t.after(() => { delete process.env.CODEX_FIXTURE_KEY; });
	const route = { ...implementationRouteFixture(), hostPreflight: { timeoutMs: 1000, passEnv: [] } };
	const { rootDir } = workspace(t, dir => writeRoutes(dir, [route]));
	const controller = new AbortController();
	const built = createNativeCodexWorkspace(options(rootDir, controller.signal));
	assert.equal(createNativeCodexCli.length, 1);
	assert.equal(createNativeCodexWorkspace.length, 1);
	const encoded = JSON.stringify(built, (_key, value) => typeof value === 'function' ? undefined : value);
	assert.equal(encoded.includes(secret), false);
	const command = built.codexCandidateQualification.hostCommand;
	assert.throws(() => command.assertPassEnv(['CODEX_FIXTURE_KEY']), error =>
		error.code === 'INVALID_INPUT' && !String(error.message).includes(secret));
	assert.throws(() => command.run({
		argv: ['true'], cwd: rootDir, env: { CODEX_FIXTURE_KEY: secret, PATH: process.env.PATH ?? '' },
		timeoutMs: 1000, signal: controller.signal,
	}), error => error.code === 'INVALID_INPUT' && !String(error.message).includes(secret));
	const pending = command.run({
		argv: ['sleep', '30'], cwd: rootDir, env: { PATH: process.env.PATH ?? '' }, timeoutMs: 30_000, signal: controller.signal,
	});
	controller.abort();
	assert.equal((await pending).timedOut, true);
});
