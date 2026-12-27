import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { CommandRegistrationSchema } from '../policy/contracts/quality-evidence-schema.ts';
import { commandBindingHash, commandScope, recordPins, resolveExecutable } from '../host/command-evidence.ts';
import { createPinnedLinuxRunners } from './pinned-linux-runners.ts';

const probe = spawnSync('/usr/bin/bwrap', ['--unshare-user', '--unshare-pid', '--unshare-net', '--ro-bind',
	'/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true']);
const skip = probe.status === 0 ? false : 'Bubblewrap user, PID and network namespaces unavailable';
const pnpmDirectory = process.env.SDLC_TEST_PNPM_DISTRIBUTION;
const secretName = 'SDLC_PINNED_RUNNER_TEST_SENTINEL';

function source(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-native-runners-test-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function command(snapshotDirectory, program, overrides = {}) {
	return { argv: ['node', '-e', program], snapshotDirectory, maxOutputBytes: 512, timeoutMs: 5000,
		readOnlySource: true, signal: new AbortController().signal, ...overrides };
}

test('pinned checks and independent verification run only inside a read-only credential-free source namespace', { skip }, async t => {
	const dir = source(t);
	const runners = createPinnedLinuxRunners();
	const hostNet = fs.readlinkSync('/proc/self/ns/net');
	const previous = process.env[secretName];
	process.env[secretName] = 'not-for-the-sandbox';
	t.after(() => {
		if (previous === undefined) delete process.env[secretName];
		else process.env[secretName] = previous;
	});
	fs.writeFileSync(path.join(dir, 'a.js'), 'candidate');
	const program = `
		const assert = require('node:assert/strict');
		const fs = require('node:fs');
		assert.equal(process.env[${JSON.stringify(secretName)}], undefined);
		assert.equal(process.cwd(), '/source');
		assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), ${JSON.stringify(hostNet)});
		assert.equal(fs.existsSync('/source/.git'), false);
		assert.equal(fs.existsSync(${JSON.stringify(dir)}), false);
		assert.equal(fs.readFileSync('a.js', 'utf8'), 'candidate');
		assert.throws(() => fs.writeFileSync('a.js', 'changed'), { code: 'EROFS' });
		console.log('checked');
	`;
	assert.deepEqual(await runners.checkRunner(command(dir, program)), { exitCode: 0, output: 'checked\n' });
	assert.deepEqual(await runners.verificationRunner(command(dir, 'process.exit(6)')), { exitCode: 6, output: '' });
	assert.equal(fs.readFileSync(path.join(dir, 'a.js'), 'utf8'), 'candidate');
	assert.equal(runners.preflightRunner, runners.verificationRunner);
});

test('pinned execution denies unsupported, cancelled, timed out and oversized commands', { skip }, async t => {
	const dir = source(t);
	const { verificationRunner } = createPinnedLinuxRunners();
	const run = (program, options) => Promise.resolve().then(() => verificationRunner(command(dir, program, options)));
	await assert.rejects(run('', { argv: ['sh', '-c', 'true'] }), { code: 'OPERATION_NOT_PERMITTED' });
	await assert.rejects(run('', { argv: [] }), { code: 'OPERATION_NOT_PERMITTED' });
	await assert.rejects(run('process.exit(0)', { signal: AbortSignal.abort(new Error('pre-aborted')) }), /pre-aborted/);
	await assert.rejects(run('setInterval(() => {}, 1000)', { timeoutMs: 200 }),
		error => error.metadata?.reason === 'EXECUTION_TIMEOUT');
	const aborter = new AbortController();
	const pending = run('setInterval(() => {}, 1000)', { signal: aborter.signal });
	await wait(200);
	aborter.abort();
	await assert.rejects(pending, error => error.metadata?.reason === 'EXECUTION_CANCELLED');
	await assert.rejects(run('console.log("a".repeat(4096))'), error => error.metadata?.reason === 'EXECUTION_OUTPUT_LIMIT');
});

test('pinned acceptance reads only its bounded file and revalidates the frozen command', { skip }, async t => {
	const dir = source(t);
	const cwd = path.join(dir, 'src');
	fs.mkdirSync(cwd);
	const executable = resolveExecutable(process.execPath, '');
	const script = path.join(cwd, 'report.cjs');
	const expected = '<testsuite><testcase file="src/a.spec.mjs" name="@ac AC-01 @case AC-01.1"/></testsuite>';
	fs.writeFileSync(script, `require('node:fs').writeFileSync(process.argv[2], ${JSON.stringify(expected)});`);
	const argv = [executable.path, 'report.cjs', '{reportPath}'];
	const shell = {
		kind: 'command', adapterId: 'native', protocolVersion: '1.0.0', argv, executable, cwd: 'src', packageRoot: 'src',
		caseIdentity: 'case-file-criterion', reportFormat: 'junit', retries: 0, profiles: [{ profileId: 'native',
			layers: ['unit'], capabilities: [] }], pins: recordPins(dir, 'src', [{ file: 'report.cjs' }]),
		limits: { timeoutMs: 5000, maxReportBytes: 512, maxArtifactBytes: 512, maxArtifacts: 1 },
	};
	const registration = CommandRegistrationSchema.parse({ ...shell,
		commandSha256: commandBindingHash(argv, executable.sha256, shell.pins, [], commandScope(shell)) });
	const { acceptanceRunner, assertAcceptanceRegistration } = createPinnedLinuxRunners();
	assert.doesNotThrow(() => assertAcceptanceRegistration(registration));
	const mismatch = { ...registration, argv: ['node', ...argv.slice(1)], executable: resolveExecutable('/usr/bin/true', '') };
	assert.throws(() => assertAcceptanceRegistration(mismatch),
		error => error.metadata?.reason === 'UNSUPPORTED_SANDBOX_REGISTRATION');
	const check = { registration, snapshotDirectory: dir, readOnlySource: true, timeoutMs: 5000,
		maxReportBytes: 512, baseCommitSha: 'a'.repeat(40), signal: new AbortController().signal };
	assert.deepEqual(await acceptanceRunner(check), { exitCode: 0, reportBytes: Buffer.from(expected) });
	const limited = await acceptanceRunner({ ...check, maxReportBytes: 32 });
	assert.notEqual(limited.exitCode, 0);
	assert.ok(limited.reportBytes.length <= 32);
	const otherArgv = ['pnpm', ...argv.slice(1)];
	await assert.rejects(acceptanceRunner({ ...check, registration: { ...registration, argv: otherArgv,
		commandSha256: commandBindingHash(otherArgv, executable.sha256, shell.pins, [], commandScope(shell)) } }),
		error => error.metadata?.reason === 'UNSUPPORTED_SANDBOX_REGISTRATION');
	fs.writeFileSync(script, 'throw new Error("not approved");');
	await assert.rejects(acceptanceRunner(check), /PINNED_FILE_MODIFIED/);
});

test('@ac AC-01 @case AC-01.1 pinned acceptance mounts prepared dependencies', { skip }, async t => {
	const dir = source(t);
	fs.mkdirSync(path.join(dir, 'src'));
	const view = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-acceptance-view-'));
	t.after(() => fs.rmSync(view, { recursive: true, force: true }));
	fs.mkdirSync(path.join(view, 'node_modules'));
	fs.writeFileSync(path.join(view, 'node_modules/dep.txt'), 'dep-ok');
	const executable = resolveExecutable(process.execPath, '');
	fs.writeFileSync(path.join(dir, 'src/report.cjs'),
		"const fs = require('node:fs'); fs.writeFileSync(process.argv[2], fs.readFileSync('/source/node_modules/dep.txt'));");
	const argv = [executable.path, 'report.cjs', '{reportPath}'];
	const shell = {
		kind: 'command', adapterId: 'native', protocolVersion: '1.0.0', argv, executable, cwd: 'src', packageRoot: 'src',
		caseIdentity: 'case-file-criterion', reportFormat: 'junit', retries: 0, profiles: [{ profileId: 'native',
			layers: ['unit'], capabilities: [] }], pins: recordPins(dir, 'src', [{ file: 'report.cjs' }]),
		limits: { timeoutMs: 5000, maxReportBytes: 512, maxArtifactBytes: 512, maxArtifacts: 1 },
	};
	const registration = CommandRegistrationSchema.parse({ ...shell,
		commandSha256: commandBindingHash(argv, executable.sha256, shell.pins, [], commandScope(shell)) });
	const { acceptanceRunner } = createPinnedLinuxRunners();
	const input = { registration, snapshotDirectory: dir, readOnlySource: true, timeoutMs: 5000,
		maxReportBytes: 512, baseCommitSha: 'a'.repeat(40), signal: new AbortController().signal };
	await assert.rejects(acceptanceRunner(input), error => error.metadata?.reason === 'SANDBOX_REPORT_MISSING');
	const mounted = await acceptanceRunner({ ...input, preparedMounts: { viewDirectory: view, dependencyPaths: ['node_modules'],
		runtimePaths: ['/usr/bin', ...(fs.existsSync('/usr/lib/cargo') ? ['/usr/lib/cargo'] : [])], writablePaths: [] } });
	assert.deepEqual(mounted, { exitCode: 0, reportBytes: Buffer.from('dep-ok') });
});

function live(pid) {
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, 'ascii');
		return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] !== 'Z';
	} catch (error) {
		if (error.code === 'ENOENT') return false;
		throw error;
	}
}

function children(pid) {
	return fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'ascii').trim().split(/\s+/).filter(Boolean).map(Number);
}

async function eventually(observe) {
	for (let attempt = 0; attempt < 300; attempt++) {
		const result = observe();
		if (result) return result;
		await wait(10);
	}
	assert.fail('expected namespace lifecycle observation');
}

test('engine loss tears down the namespace init and a detached command descendant', { skip }, async t => {
	const dir = source(t);
	const moduleUrl = new URL('./pinned-linux-runners.ts', import.meta.url).href;
	const program = `
		const child = require('node:child_process').spawn(process.execPath,
			['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
		child.unref();
		setInterval(() => {}, 1000);
	`;
	const engine = spawn(process.execPath, ['--input-type=module', '-e', `
		import { createPinnedLinuxRunners } from ${JSON.stringify(moduleUrl)};
		await createPinnedLinuxRunners().verificationRunner({
			...${JSON.stringify(command(dir, program, { timeoutMs: 15000 }))}, signal: new AbortController().signal,
		});
	`], { stdio: 'ignore' });
	const exited = new Promise(resolve => engine.once('close', resolve));
	t.after(async () => { engine.kill('SIGKILL'); await exited; });
	const [init, descendant] = await eventually(() => {
		if (!live(engine.pid)) assert.fail('engine quit before command started');
		const [supervisor] = children(engine.pid);
		if (!supervisor) return null;
		const [namespaceInit] = children(supervisor);
		if (!namespaceInit) return null;
		const [commandPid] = children(namespaceInit);
		if (!commandPid) return null;
		const [detachedPid] = children(commandPid);
		return detachedPid ? [namespaceInit, detachedPid] : null;
	});
	assert.equal(engine.kill('SIGKILL'), true);
	await exited;
	await eventually(() => !live(init) && !live(descendant));
});

test('the offline pnpm distribution runs an unmodified approved package check', {
	skip: skip || (!pnpmDirectory && 'Set SDLC_TEST_PNPM_DISTRIBUTION to an installed pnpm distribution'),
}, async t => {
	const dir = source(t);
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'node --test check.test.cjs' } }));
	fs.writeFileSync(path.join(dir, 'check.test.cjs'), "require('node:test')('native package check', () => {});\n");
	const { preflightRunner } = createPinnedLinuxRunners({ pnpmDirectory });
	const result = await preflightRunner(command(dir, '', { argv: ['pnpm', 'run', 'test:unit'], maxOutputBytes: 4096 }));
	assert.equal(result.exitCode, 0, result.output);
	assert.match(result.output, /native package check/);
});

function injectedRunner(t, outcome) {
	const dir = source(t);
	fs.writeFileSync(path.join(dir, 'a.mjs'), 'x');
	const preparedMounts = { viewDirectory: dir, dependencyPaths: ['node_modules', 'packages/new/dist'], runtimePaths: [], writablePaths: [] };
	const events = [];
	const runProcess = async (args, limits) => {
		events.push(fs.existsSync(path.join(dir, 'packages/new/dist')) ? 'mounted' : 'unmounted');
		await outcome(limits);
		events.push('settled');
		return { exitCode: 0, output: '' };
	};
	const { checkRunner } = createPinnedLinuxRunners({ runProcess });
	const run = signal => checkRunner({ argv: ['node', 'a.mjs'], snapshotDirectory: dir, maxOutputBytes: 64, signal, preparedMounts });
	return { dir, events, run, listing: () => fs.readdirSync(dir, { recursive: true }).sort() };
}

for (const [id, name, outcome, expectation] of [
	['AC-03.1', 'exits 0', async () => {}, undefined],
	['AC-03.2', 'exits non-zero', async () => { throw Object.assign(new Error('exit 3'), { code: 'EXIT' }); }, /exit 3/],
	['AC-03.3', 'rejects with an error', async () => { await wait(5); throw new Error('spawn failed'); }, /spawn failed/],
]) {
	test(`@ac AC-03 @case ${id} the runner releases mount points when the process ${name}`, async t => {
		const { events, run, listing } = injectedRunner(t, outcome);
		const before = listing();
		if (expectation) await assert.rejects(run(new AbortController().signal), expectation);
		else await run(new AbortController().signal);
		assert.ok(events.includes('mounted'));
		assert.deepEqual(listing(), before);
	});
}

test('@ac AC-03 @case AC-03.4 the runner releases mount points when the signal aborts', async t => {
	const controller = new AbortController();
	const { run, listing } = injectedRunner(t, limits => new Promise((_, reject) => {
		limits.signal.addEventListener('abort', () => reject(limits.signal.reason));
		setTimeout(() => controller.abort(new Error('aborted')), 5);
	}));
	const before = listing();
	await assert.rejects(run(controller.signal), /aborted/);
	assert.deepEqual(listing(), before);
});

test('@ac AC-03 @case AC-03.5 release does not run before the process has settled', async t => {
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	const { dir, run } = injectedRunner(t, () => gate);
	const running = run(new AbortController().signal);
	await wait(20);
	assert.equal(fs.existsSync(path.join(dir, 'packages/new/dist')), true);
	release();
	await running;
	assert.equal(fs.existsSync(path.join(dir, 'packages/new')), false);
});
