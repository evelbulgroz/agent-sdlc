import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { SdlcError } from '../policy/errors.ts';

const infoSchema = z.object({ 'child-pid': z.number().int().positive() });

function processIdentity(pid: number) {
	try {
		const text = fs.readFileSync(`/proc/${pid}/stat`, 'ascii');
		const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
		return { state: fields[0], parent: Number(fields[1]), started: fields[19] };
	} catch (error) {
		if (error instanceof Error && 'code' in error && ['ENOENT', 'ESRCH'].includes(String(error.code))) return null;
		throw error;
	}
}

function failure(reason: string) {
	return new SdlcError('TASK_EXECUTION_FAILED', 'Isolated Linux check did not produce usable execution evidence', { reason });
}

/**
 * The sandbox's PID 1 waits for a one-byte permit on stdin before starting the command.
 * The engine retains the permit channel until settlement. Cancellation or engine
 * loss closes it, causing PID 1 to exit and the kernel to tear down all descendants.
 */
export async function executePinnedLinuxProcess(args: readonly string[], limits: Readonly<{
	timeoutMs: number; maxOutputBytes: number; maxFileBytes: number; signal: AbortSignal;
}>) {
	const { signal, timeoutMs, maxOutputBytes, maxFileBytes } = limits;
	signal.throwIfAborted();
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 ||
		!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0 ||
		!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) throw failure('INVALID_EXECUTION_LIMITS');
	const child = spawn('/usr/bin/prlimit', ['--core=0:0', `--fsize=${maxFileBytes}:${maxFileBytes}`, '--', '/usr/bin/bwrap',
		'--info-fd', '3', '--as-pid-1', '--die-with-parent', ...args], {
		env: {}, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
	});
	const chunks: Buffer[] = [];
	const info: Buffer[] = [];
	let bytes = 0;
	let infoBytes = 0;
	let reason: string | null = null;
	const launch: { identity?: { pid: number; started: string } } = {};
	const stop = (why: string) => {
		reason ??= why;
		child.stdin?.end();
	};
	const abort = () => stop('EXECUTION_CANCELLED');
	const timer = setTimeout(() => stop('EXECUTION_TIMEOUT'), timeoutMs);
	signal.addEventListener('abort', abort, { once: true });
	if (signal.aborted) abort();
	const collect = (chunk: Buffer) => {
		if (reason) return;
		bytes += chunk.length;
		if (bytes > maxOutputBytes) stop('EXECUTION_OUTPUT_LIMIT');
		else chunks.push(chunk);
	};
	child.stdout?.on('data', collect);
	child.stderr?.on('data', collect);
	child.stdin?.on('error', () => stop('SANDBOX_START_UNCONFIRMED'));
	child.on('error', () => stop('SANDBOX_UNAVAILABLE'));
	const status = child.stdio[3];
	if (!(status instanceof Readable)) stop('SANDBOX_START_UNCONFIRMED');
	else {
		status.on('error', () => stop('SANDBOX_START_UNCONFIRMED'));
		status.on('data', (chunk: Buffer) => {
			infoBytes += chunk.length;
			if (infoBytes > 4096) stop('SANDBOX_START_UNCONFIRMED');
			else info.push(chunk);
		});
		status.on('end', () => {
			if (reason || !child.stdin) return;
			try {
				const parsed = infoSchema.parse(JSON.parse(Buffer.concat(info).toString('utf8')));
				const pid = parsed['child-pid'];
				const seen = processIdentity(pid);
				if (!seen?.started || seen.parent !== child.pid) return stop('SANDBOX_START_UNCONFIRMED');
				launch.identity = { pid, started: seen.started };
				child.stdin.write(Buffer.from([1]));
			} catch {
				stop('SANDBOX_START_UNCONFIRMED');
			}
		});
	}
	try {
		const exitCode = await new Promise<number | null>(resolve => child.once('close', resolve));
		// An externally terminated supervisor can exit before the kernel has reaped PID 1.
		const launched = launch.identity;
		if (launched) {
			for (;;) {
				const observed = processIdentity(launched.pid);
				if (!observed || observed.started !== launched.started || observed.state === 'Z') break;
				await wait(10);
			}
		}
		if (reason || !launched || exitCode === null) throw failure(reason ?? 'SANDBOX_START_UNCONFIRMED');
		const output = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
		return { exitCode, output };
	} finally {
		clearTimeout(timer);
		signal.removeEventListener('abort', abort);
		child.stdin?.destroy();
	}
}
