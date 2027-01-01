// Constructed host-preflight environment, secret redaction, and process-group commands.
// The runner returns raw child output. Callers redact before anything is stored.
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { SdlcError } from '../policy/errors.ts';

export const HOST_PREFLIGHT_REDACTION = '[redacted]';

export interface HostCommandResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

export interface HostCommandRun {
	readonly argv: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly timeoutMs: number;
	readonly signal: AbortSignal;
}

export interface PinnedHostCommandPort {
	assertPassEnv(passEnv: readonly string[]): void;
	run(input: HostCommandRun): Promise<HostCommandResult>;
}

export function missingPassEnv(passEnv: readonly string[], source: NodeJS.ProcessEnv): string | null {
	return passEnv.find(name => source[name] === undefined) ?? null;
}

export function passEnvSecrets(passEnv: readonly string[], source: NodeJS.ProcessEnv): string[] {
	return passEnv.flatMap(name => {
		const value = source[name];
		return typeof value === 'string' && value.length >= 8 ? [value] : [];
	}).sort((left, right) => right.length - left.length);
}

/** PATH, CI, LANG, a private HOME and TMPDIR, plus listed variables. Nothing else is copied. */
export function buildHostCommandEnv({
	passEnv, source, pathValue, privateHome, privateTmp,
}: {
	passEnv: readonly string[];
	source: NodeJS.ProcessEnv;
	pathValue: string;
	privateHome: string;
	privateTmp: string;
}): Record<string, string> {
	const missing = missingPassEnv(passEnv, source);
	if (missing) {
		throw new SdlcError('TASK_EXECUTION_FAILED', `Host preflight variable ${missing} is unset`, {
			reason: 'PINNED_HOST_PREFLIGHT_UNUSABLE', stage: 'environment', variable: missing,
		});
	}
	const env: Record<string, string> = {
		PATH: pathValue, CI: 'true', LANG: 'C.UTF-8',
		HOME: passEnv.includes('HOME') ? String(source.HOME) : privateHome,
		TMPDIR: privateTmp,
	};
	for (const name of passEnv) {
		if (name !== 'HOME') env[name] = String(source[name]);
	}
	return env;
}

export function redactSecrets<T>(value: T, secrets: readonly string[]): T {
	const needles = [...secrets].filter(secret => secret.length >= 8).sort((left, right) => right.length - left.length);
	const visit = (current: unknown): unknown => {
		if (typeof current === 'string') {
			return needles.reduce((text, secret) => text.split(secret).join(HOST_PREFLIGHT_REDACTION), current);
		}
		if (Array.isArray(current)) return current.map(visit);
		if (current && typeof current === 'object') {
			return Object.fromEntries(Object.entries(current).map(([key, entry]) => [key, visit(entry)]));
		}
		return current;
	};
	return visit(value) as T;
}

/** Emits null or a safe integer; without a callback the current timeout is only floored. No time left starts nothing. */
export function clampPreparationTimeout(current: number, remainingMs?: () => number): number | null {
	const own = Math.floor(current);
	if (!Number.isSafeInteger(own) || own <= 0) return null;
	if (!remainingMs) return own;
	const whole = Math.floor(remainingMs());
	if (!Number.isFinite(whole) || whole <= 0) return null;
	return Math.min(own, whole);
}

export function runHostCommandSync(argv: readonly string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }): string {
	return execFileSync(argv[0] ?? '', argv.slice(1), {
		cwd: options.cwd, env: options.env, timeout: options.timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	});
}

export function runProcessGroup(input: HostCommandRun): Promise<HostCommandResult> {
	if (input.timeoutMs <= 0 || input.signal.aborted) {
		return Promise.resolve({ exitCode: 1, stdout: '', stderr: '', timedOut: true });
	}
	return new Promise((resolve, reject) => {
		const child = spawn(input.argv[0] ?? '', input.argv.slice(1), {
			cwd: input.cwd, env: { ...input.env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		const finish = (error?: Error, result?: HostCommandResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			input.signal.removeEventListener('abort', onAbort);
			if (error) reject(error);
			else resolve(result as HostCommandResult);
		};
		const kill = () => {
			timedOut = true;
			if (child.pid) {
				try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group has already exited */ }
			}
		};
		const timer = setTimeout(kill, input.timeoutMs);
		const onAbort = () => kill();
		if (input.signal.aborted) onAbort();
		else input.signal.addEventListener('abort', onAbort, { once: true });
		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
		child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
		child.once('error', error => finish(error));
		child.once('close', code => finish(undefined, { exitCode: code ?? 1, stdout, stderr, timedOut }));
	});
}

export function createLauncherHostCommand(credentialEnv: string | undefined): PinnedHostCommandPort {
	return {
		assertPassEnv(passEnv) {
			if (credentialEnv && passEnv.includes(credentialEnv)) {
				throw new SdlcError('INVALID_INPUT', `Host preflight cannot pass ${credentialEnv}`, { variable: credentialEnv });
			}
		},
		run(input) {
			if (credentialEnv && Object.hasOwn(input.env, credentialEnv)) {
				throw new SdlcError('INVALID_INPUT', `Host preflight cannot pass ${credentialEnv}`, { variable: credentialEnv });
			}
			return runProcessGroup(input);
		},
	};
}
