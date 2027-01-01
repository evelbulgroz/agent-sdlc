import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VerificationPreparationSchema } from '../host/verification-preparation-schema.ts';
import type { NormalizedPreparationPrerequisite } from '../host/verification-preparation.ts';
import { changedPreparationPaths, snapshotPreparationWorktree } from './preparation-worktree-snapshot.ts';
import { populatePrerequisiteCandidateView } from './prerequisite-candidate-view.ts';
import { validatePrerequisiteOutputs } from './prerequisite-output-validation.ts';
import { inspectPrerequisiteTrace } from './prerequisite-syscall-audit.ts';
import { prerequisiteSyscallFilter } from './prerequisite-syscall-filter.ts';

export type IsolatedPreparationFailure = 'sandbox-unavailable' | 'invalid-timeout' | 'invalid-step' | 'sandbox-tool-missing' |
	'invalid-trace' | 'audit-incomplete' | 'denied-write' |
	'prerequisite-failed' | 'timeout' | 'interrupted' | 'missing-output' | 'unsafe-output' | 'source-modified';

export interface IsolatedPrerequisiteResult {
	readonly reason: IsolatedPreparationFailure | null;
	readonly exitCode: number | null;
	readonly signal: string | null;
	readonly paths?: readonly string[];
	/** Operator-facing cause; never persisted as evidence. */
	readonly cause?: string;
}

const MAX_TRACE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

function result(reason: IsolatedPreparationFailure | null, exitCode: number | null = null, signal: string | null = null, cause?: unknown): IsolatedPrerequisiteResult {
	return cause === undefined ? { reason, exitCode, signal } : { reason, exitCode, signal, cause: cause instanceof Error ? cause.message.slice(0, 400) : String(cause).slice(0, 400) };
}

function joinPackage(packagePath: string, relative: string): string {
	return packagePath === '.' ? relative : `${packagePath}/${relative}`;
}

function checkDirectoryPath(root: string, relative: string, create: boolean): void {
	let current = root;
	const segments = relative.split('/');
	for (const [index, segment] of segments.entries()) {
		current = path.join(current, segment);
		try {
			if (!fs.lstatSync(current).isDirectory()) throw new Error('Unsafe output directory');
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
			if (create) fs.mkdirSync(current, { mode: 0o700 });
			else if (index !== segments.length - 1) throw error;
		}
	}
}

export function assertRuntime(runtime: string, worktreeDir: string): void {
	const actual = fs.realpathSync(runtime);
	const root = fs.realpathSync(worktreeDir);
	const home = fs.realpathSync(os.homedir());
	const overlap = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
	if (overlap(actual, root) || overlap(actual, home) || actual.split('/').includes('.git')) {
		throw new Error('Unsafe runtime path');
	}
}

export function runtimeArguments(paths: readonly string[]): string[] {
	const directoryMounts = paths.filter((entry) => fs.statSync(entry).isDirectory());
	const covered = (candidate: string): boolean => paths.includes(candidate) ||
		directoryMounts.some((entry) => candidate.startsWith(`${entry}/`));
	return paths.flatMap((runtime) => {
		if (directoryMounts.some((entry) => entry !== runtime && runtime.startsWith(`${entry}/`))) return [];
		const stat = fs.lstatSync(runtime);
		if (stat.isSymbolicLink() && fs.statSync(runtime).isFile()) {
			const target = fs.readlinkSync(runtime);
			const resolved = path.resolve(path.dirname(runtime), target);
			if (!covered(resolved)) throw new Error('Runtime symlink target is not declared');
			return ['--symlink', target, runtime];
		}
		return ['--ro-bind', runtime, runtime];
	});
}

function parseInfo(text: string): boolean {
	try {
		const info: unknown = JSON.parse(text);
		if (!info || typeof info !== 'object' || Array.isArray(info)) return false;
		const record = info as Record<string, unknown>;
		return ['child-pid', 'ipc-namespace', 'mnt-namespace', 'net-namespace', 'pid-namespace', 'uts-namespace']
			.every((key) => typeof record[key] === 'number' && Number.isSafeInteger(record[key]) && Number(record[key]) > 0);
	} catch {
		return false;
	}
}

export const isAcceptedPrerequisiteTimeout = (timeoutMs: number): boolean => Number.isSafeInteger(timeoutMs) && timeoutMs > 0;

/**
 * Runs one already-authorized prerequisite in a private view. No command output or trace is returned.
 * The caller is responsible for command-policy and frozen-selection checks before invoking this helper.
 */
export function runIsolatedPrerequisite({
	worktreeDir, step, secretPaths = [], timeoutMs = DEFAULT_TIMEOUT_MS,
}: {
	readonly worktreeDir: string;
	readonly step: NormalizedPreparationPrerequisite;
	readonly secretPaths?: readonly string[];
	readonly timeoutMs?: number;
}): IsolatedPrerequisiteResult {
	if (!isAcceptedPrerequisiteTimeout(timeoutMs)) return result('invalid-timeout', null, null, `timeoutMs ${String(timeoutMs)} is not a positive safe integer`);
	const schema = VerificationPreparationSchema.safeParse({ builds: [], prerequisites: [{ ...step, dependsOn: [] }] });
	if (!schema.success) return result('invalid-step', null, null, schema.error.message);
	if (
		step.runtimePaths.some((entry) => entry === '/workspace' || entry.startsWith('/workspace/')) ||
		step.outputPathPrefixes.some((entry) => joinPackage(step.packagePath, entry).split('/').some((part) => part === '.git' || part === '.agent-sdlc'))) {
		return result('invalid-step', null, null, 'runtime or output path is not permitted');
	}
	let temp: string | null = null;
	let filterFd: number | null = null;
	try {
		for (const executable of ['/usr/bin/bwrap', '/usr/bin/strace', '/usr/bin/cat', '/bin/sh']) {
			try { fs.accessSync(executable, fs.constants.X_OK); } catch (error) { return result('sandbox-tool-missing', null, null, `${executable}: ${(error as Error).message}`); }
		}
		for (const runtime of step.runtimePaths) assertRuntime(runtime, worktreeDir);
		const filter = prerequisiteSyscallFilter(process.platform, process.arch);
		const root = fs.realpathSync(worktreeDir);
		const outputs = step.outputPathPrefixes.map((entry) => joinPackage(step.packagePath, entry));
		const before = snapshotPreparationWorktree(root, outputs);
		for (const output of outputs) checkDirectoryPath(root, output, false);
		validatePrerequisiteOutputs(root, outputs, outputs);
		temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-isolated-prerequisite-'));
		const view = path.join(temp, 'view');
		const staged = path.join(temp, 'outputs');
		fs.mkdirSync(view, { mode: 0o700 });
		fs.mkdirSync(staged, { mode: 0o700 });
		populatePrerequisiteCandidateView({ worktreeDir: root, viewDir: view, dependencyPaths: step.dependencyPaths, secretPaths });
		for (const output of outputs) {
			checkDirectoryPath(view, output, true);
			checkDirectoryPath(staged, output, true);
		}
		const filterPath = path.join(temp, 'filter');
		fs.writeFileSync(filterPath, filter, { mode: 0o600, flag: 'wx' });
		filterFd = fs.openSync(filterPath, 'r');
		fs.unlinkSync(filterPath);
		const args = [
			'-f', '-qq', '-yy', '-s', '256', '-o', '|/usr/bin/cat >&4',
			'-e', 'trace=%file,%desc,%memory,io_uring_setup,io_uring_enter,io_uring_register,io_setup,io_submit',
			'/bin/sh', '-c', 'exec 4>&-; exec /usr/bin/bwrap "$@"', 'sdlc-sandbox',
			'--seccomp', '3', '--info-fd', '5', '--die-with-parent', '--unshare-user', '--unshare-pid',
			'--unshare-ipc', '--unshare-uts', '--unshare-net', step.scratchView ? '--bind' : '--ro-bind', view, '/workspace',
			'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
			...runtimeArguments(step.runtimePaths),
			...outputs.flatMap((output) => ['--bind', path.join(staged, output), `/workspace/${output}`]),
			'--clearenv', '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
			'--setenv', 'HOME', '/nonexistent', '--setenv', 'TMPDIR', '/tmp',
			'--setenv', 'CI', 'true', '--setenv', 'COREPACK_HOME', '/workspace/.corepack',
			'--setenv', 'COREPACK_ENABLE_NETWORK', '0', '--setenv', 'COREPACK_DEFAULT_TO_LATEST', '0',
			'--setenv', 'DISABLE_V8_COMPILE_CACHE', '1',
			'--chdir', '/workspace', '--', ...step.argv,
		];
		const run = spawnSync('/usr/bin/strace', args, {
			encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore', filterFd, 'pipe', 'pipe'],
			timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_TRACE_BYTES,
			env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C' },
		});
		if (run.error) return result((run.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'timeout' : 'audit-incomplete', run.status, run.signal);
		if (!parseInfo(typeof run.output[5] === 'string' ? run.output[5] : '')) return result('invalid-trace', run.status, run.signal, 'sandbox info stream is not a valid namespace record');
		const audit = inspectPrerequisiteTrace(typeof run.output[4] === 'string' ? run.output[4] : '');
		if (audit) return result(audit, run.status, run.signal);
		if (run.signal) return result('interrupted', run.status, run.signal);
		if (run.status !== 0) return result('prerequisite-failed', run.status, run.signal);
		let missing: string[];
		try {
			missing = validatePrerequisiteOutputs(staged, outputs, step.requiredOutputs.map((entry) => joinPackage(step.packagePath, entry)));
		} catch (error) {
			return result('unsafe-output', run.status, null, error);
		}
		if (missing.length) {
			return { ...result('missing-output', run.status), paths: step.requiredOutputs.filter((entry) => missing.includes(joinPackage(step.packagePath, entry))) };
		}
		if (changedPreparationPaths(before, snapshotPreparationWorktree(root, outputs)).length) return result('source-modified', run.status);
		for (const output of outputs) {
			checkDirectoryPath(root, output, false);
			validatePrerequisiteOutputs(root, [output], [output]);
			const target = path.join(root, output);
			fs.rmSync(target, { recursive: true, force: true });
			fs.cpSync(path.join(staged, output), target, { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false });
		}
		return result(null, run.status);
	} catch (error) {
		return result('sandbox-unavailable', null, null, error);
	} finally {
		if (filterFd !== null) fs.closeSync(filterFd);
		if (temp) fs.rmSync(temp, { recursive: true, force: true });
	}
}
