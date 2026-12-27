import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { executePinnedLinuxProcess } from '../execution/pinned-linux-process.ts';
import { substituteArgv, verifyCommandRegistration } from '../host/command-evidence.ts';
import { assertEvidenceDirectory, readEvidenceFile } from '../host/evidence-files.ts';
import { SdlcError } from '../policy/errors.ts';
import { PREPARED_CHECK_TIMEOUT_MS, pinnedMountArguments } from './pinned-prerequisite-mounts.ts';
import { withSandboxEtc } from './pinned-sandbox-etc.ts';
import type { PinnedCheckRunner } from './pinned-named-check.ts';
import type { PinnedAcceptanceRunner } from './pinned-task-acceptance.ts';
import type { PinnedVerificationRunner } from './pinned-task-verification.ts';

const NODE = '/runtime/bin/node';
const PNPM = '/runtime/pnpm/bin/pnpm.cjs';
const REPORT = '/report/result';
const SOURCE = '/source';
const MAX_TIMEOUT_MS = 30_000;
const SCRATCH_BYTES = 64 * 1024 * 1024;
const permitAndRun = `
	let started = false;
	process.stdin.on('end', () => process.exit(125));
	process.stdin.on('error', () => process.exit(125));
	process.stdin.on('data', permit => {
		if (started || permit.length !== 1 || permit[0] !== 1 || process.pid !== 1) process.exit(125);
		started = true;
		const child = require('node:child_process').spawn(process.execPath, process.argv.slice(1),
			{ stdio: ['ignore', 'inherit', 'inherit'] });
		child.once('error', () => process.exit(125));
		child.once('exit', status => process.exit(status ?? 125));
	});
`;

function deny(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned Linux runner cannot execute this command', { reason });
}

function runtimeMounts(node: string, pnpmDirectory?: string) {
	const triplet = process.arch === 'x64' ? 'x86_64-linux-gnu' : process.arch === 'arm64' ? 'aarch64-linux-gnu' : null;
	if (process.platform !== 'linux' || !triplet) return deny('LINUX_RUNTIME_UNAVAILABLE');
	const libraries = `/usr/lib/${triplet}`;
	const loader = process.arch === 'x64' ? '/lib64/ld-linux-x86-64.so.2' : '/lib/ld-linux-aarch64.so.1';
	for (const binary of ['/usr/bin/bwrap', '/usr/bin/prlimit', node]) fs.accessSync(binary, fs.constants.X_OK);
	const mounts = [
		'--ro-bind', fs.realpathSync(libraries), libraries,
		'--ro-bind', fs.realpathSync(libraries), `/lib/${triplet}`,
		'--ro-bind', fs.realpathSync(loader), loader,
		'--ro-bind', node, NODE,
	];
	if (pnpmDirectory) {
		const metadata = JSON.parse(readEvidenceFile(pnpmDirectory, 'package.json', 1024 * 1024).toString('utf8'));
		if (metadata?.name !== 'pnpm') return deny('INVALID_PNPM_DISTRIBUTION');
		readEvidenceFile(pnpmDirectory, 'bin/pnpm.cjs', 1024 * 1024);
		assertEvidenceDirectory(path.join(pnpmDirectory, 'dist'));
		mounts.push('--ro-bind', path.join(pnpmDirectory, 'package.json'), '/runtime/pnpm/package.json',
			'--ro-bind', path.join(pnpmDirectory, 'bin'), '/runtime/pnpm/bin',
			'--ro-bind', path.join(pnpmDirectory, 'dist'), '/runtime/pnpm/dist',
			'--ro-bind', fs.realpathSync('/bin/sh'), '/bin/sh');
	}
	return mounts;
}

export function createPinnedLinuxRunners({ pnpmDirectory, runProcess = executePinnedLinuxProcess }: {
	readonly pnpmDirectory?: string; readonly runProcess?: typeof executePinnedLinuxProcess;
} = {}): {
	checkRunner: PinnedCheckRunner; verificationRunner: PinnedVerificationRunner;
	acceptanceRunner: PinnedAcceptanceRunner; preflightRunner: PinnedVerificationRunner;
	assertAcceptanceRegistration: (registration: Parameters<PinnedAcceptanceRunner>[0]['registration']) => void;
} {
	const node = fs.realpathSync(process.execPath);
	const mounts = runtimeMounts(node, pnpmDirectory);
	const execute = ({ argv, snapshotDirectory, timeoutMs, signal, maxOutputBytes, preparedMounts }: Parameters<PinnedVerificationRunner>[0],
		cwd = '.', report?: { file: string; maxBytes: number },
	) => {
		signal.throwIfAborted();
		assertEvidenceDirectory(snapshotDirectory);
		if (path.isAbsolute(cwd) || cwd.split('/').includes('..')) return deny('INVALID_SANDBOX_CWD');
		assertEvidenceDirectory(path.join(snapshotDirectory, cwd));
		const [command, ...args] = argv;
		const prefix = command === 'node' || command === node ? [] :
			command === 'pnpm' && pnpmDirectory ? [PNPM] : null;
		if (!prefix || !args.length || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
			return deny('UNSUPPORTED_SANDBOX_COMMAND');
		}
		const prepared = pinnedMountArguments(preparedMounts, snapshotDirectory);
		const searchPath = ['/runtime/bin', '/bin', ...prepared.pathDirectories].join(':');
		const settled = withSandboxEtc(undefined, etc => runProcess([
			'--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
			'--disable-userns', '--assert-userns-disabled', '--cap-drop', 'ALL', '--new-session',
			'--tmpfs', '/', '--proc', '/proc', '--dev', '/dev', '--remount-ro', '/dev',
			'--size', String(SCRATCH_BYTES), '--tmpfs', '/tmp',
			...mounts, ...etc, '--ro-bind', snapshotDirectory, SOURCE, ...prepared.args,
			...(report ? ['--bind', report.file, REPORT] : []),
			'--clearenv', '--setenv', 'PATH', searchPath, '--setenv', 'HOME', '/tmp',
			'--setenv', 'TMPDIR', '/tmp', '--setenv', 'CI', 'true', '--setenv', 'npm_config_offline', 'true',
			'--setenv', 'pnpm_config_verify_deps_before_run', 'false',
			'--setenv', 'COREPACK_ENABLE_NETWORK', '0', '--chdir', path.posix.join(SOURCE, cwd),
			'--remount-ro', '/', '--', NODE, '-e', permitAndRun, '--', ...prefix, ...args,
		], { timeoutMs: Math.min(timeoutMs, preparedMounts ? PREPARED_CHECK_TIMEOUT_MS : MAX_TIMEOUT_MS), signal, maxOutputBytes,
			maxFileBytes: report?.maxBytes ?? SCRATCH_BYTES }));
		// Release only after the sandbox has settled, so no descendant can still be using a mount point.
		return settled.finally(prepared.release);
	};
	const verificationRunner: PinnedVerificationRunner = input => execute(input);
	const assertAcceptanceRegistration = (registration: Parameters<PinnedAcceptanceRunner>[0]['registration']) => {
		const [command] = registration.argv;
		if (registration.executable.path !== node || (command !== node && command !== 'node') || registration.pretest?.length) {
			return deny('UNSUPPORTED_SANDBOX_REGISTRATION');
		}
	};
	const acceptanceRunner: PinnedAcceptanceRunner = async input => {
		const { registration, snapshotDirectory, maxReportBytes, baseCommitSha, signal, timeoutMs, preparedMounts } = input;
		assertAcceptanceRegistration(registration);
		if (!Number.isSafeInteger(maxReportBytes) || maxReportBytes <= 0 || maxReportBytes > registration.limits.maxReportBytes ||
			!/^[a-f0-9]{40}$/.test(baseCommitSha)) return deny('UNSUPPORTED_SANDBOX_REGISTRATION');
		const deadline = performance.now() + Math.min(timeoutMs, registration.limits.timeoutMs, preparedMounts ? PREPARED_CHECK_TIMEOUT_MS : MAX_TIMEOUT_MS);
		const remaining = () => {
			signal.throwIfAborted();
			const ms = Math.floor(deadline - performance.now());
			if (!Number.isSafeInteger(ms) || ms <= 0) return deny('SANDBOX_REPORT_DEADLINE');
			return ms;
		};
		remaining();
		verifyCommandRegistration(snapshotDirectory, registration);
		const argv = substituteArgv(registration.argv, { reportPath: REPORT, baseSha: baseCommitSha });
		if (!argv.slice(1).some(arg => arg === REPORT || arg.endsWith(`=${REPORT}`))) return deny('SANDBOX_REPORT_NOT_BOUND');
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-isolated-report-'));
		const file = path.join(directory, 'result');
		try {
			fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
			const { exitCode } = await execute({ argv, snapshotDirectory, readOnlySource: true, signal,
				timeoutMs: remaining(), maxOutputBytes: 64 * 1024, preparedMounts },
			registration.cwd, { file, maxBytes: maxReportBytes });
			verifyCommandRegistration(snapshotDirectory, registration);
			const reportBytes = readEvidenceFile(directory, 'result', maxReportBytes);
			if (!reportBytes.length) return deny('SANDBOX_REPORT_MISSING');
			remaining();
			return { exitCode, reportBytes };
		} finally {
			fs.rmSync(file, { force: true });
			fs.rmdirSync(directory);
		}
	};
	return {
		checkRunner: input => execute({ ...input, readOnlySource: true,
			timeoutMs: input.preparedMounts ? PREPARED_CHECK_TIMEOUT_MS : MAX_TIMEOUT_MS }),
		verificationRunner, acceptanceRunner, assertAcceptanceRegistration, preflightRunner: verificationRunner,
	};
}
