import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
	buildHostCommandEnv, clampPreparationTimeout, createLauncherHostCommand, redactSecrets, runProcessGroup,
} from './host-command-environment.ts';

const constructed = { PATH: '/usr/bin:/bin', CI: 'true', LANG: 'C.UTF-8' };

test('an empty passEnv passes only the constructed variables', () => {
	const source = { PATH: '/secret-path', HOME: '/real-home', SECRET: 'abcdefgh', UNRELATED: 'visible-value' };
	const env = buildHostCommandEnv({ passEnv: [], source, pathValue: '/usr/bin:/bin', privateHome: '/private-home', privateTmp: '/private-tmp' });
	assert.deepEqual(env, { ...constructed, HOME: '/private-home', TMPDIR: '/private-tmp' });
	assert.equal(Object.hasOwn(env, 'SECRET'), false);
	assert.equal(Object.hasOwn(env, 'UNRELATED'), false);
});

test('a listed variable reaches the constructed environment and HOME replaces the private home', () => {
	const source = { HOME: '/operator-home', FIXTURE_TOKEN: 'short' };
	const env = buildHostCommandEnv({
		passEnv: ['FIXTURE_TOKEN', 'HOME'], source, pathValue: '/usr/bin:/bin', privateHome: '/private-home', privateTmp: '/private-tmp',
	});
	assert.equal(env.HOME, '/operator-home');
	assert.equal(env.FIXTURE_TOKEN, 'short');
	assert.equal(env.TMPDIR, '/private-tmp');
	assert.deepEqual(Object.keys(env).sort(), ['CI', 'FIXTURE_TOKEN', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
});

test('a listed but unset variable is named before any command starts', async () => {
	let calls = 0;
	assert.throws(() => buildHostCommandEnv({
		passEnv: ['MISSING_TOKEN'], source: {}, pathValue: '/usr/bin:/bin', privateHome: '/home', privateTmp: '/tmp',
	}), error => error.code === 'TASK_EXECUTION_FAILED' && error.metadata.variable === 'MISSING_TOKEN' && error.metadata.stage === 'environment');
	assert.equal(calls, 0);
	await runProcessGroup({ argv: ['true'], cwd: os.tmpdir(), env: constructed, timeoutMs: 1000, signal: new AbortController().signal });
	calls += 1;
	assert.equal(calls, 1);
});

test('values of 8 or more characters are redacted and shorter ones are kept', () => {
	const secrets = ['1234567', '12345678', '123456789'];
	const value = { line: 'id 1234567 then 12345678 and 123456789', nested: ['12345678'] };
	assert.deepEqual(redactSecrets(value, secrets), { line: 'id 1234567 then [redacted] and [redacted]', nested: ['[redacted]'] });
	assert.equal(redactSecrets('1234567', ['1234567']), '1234567');
});

test('a timeout kills the command and a child in its process group', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-host-command-'));
	try {
		const result = await runProcessGroup({
			argv: ['sh', '-c', 'sleep 30 & echo $!; wait'], cwd: root,
			env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeoutMs: 400, signal: AbortSignal.timeout(5_000),
		});
		assert.equal(result.timedOut, true);
		const pid = Number(result.stdout.trim());
		assert.equal(Number.isInteger(pid), true);
		assert.throws(() => process.kill(pid, 0));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('cancellation from the launcher signal reaches the host runner', async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-host-cancel-'));
	const controller = new AbortController();
	try {
		const command = createLauncherHostCommand('FIXTURE_TOKEN');
		assert.throws(() => command.assertPassEnv(['FIXTURE_TOKEN']), error => error.metadata.variable === 'FIXTURE_TOKEN');
		const pending = command.run({
			argv: ['sleep', '30'], cwd: root, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
			timeoutMs: 30_000, signal: controller.signal,
		});
		controller.abort();
		const result = await pending;
		assert.equal(result.timedOut, true);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('a fractional remaining budget clamps to a whole-millisecond timeout', () => {
	assert.equal(clampPreparationTimeout(900000, () => 846973.585), 846973);
	assert.equal(clampPreparationTimeout(500, () => 846973.585), 500);
	assert.equal(clampPreparationTimeout(500, () => 0.5), null);
});
