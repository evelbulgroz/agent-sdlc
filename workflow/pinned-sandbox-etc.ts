import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { preparationFailed, type PinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';

export const SANDBOX_HOSTS = '127.0.0.1 localhost\n::1 localhost\n';
export const SANDBOX_NSSWITCH = 'hosts: files\n';

/** Writes the two synthetic name-resolution files and binds them read-only; the private directory is always removed. */
export async function withSandboxEtc<T>(
	_mounts: PinnedPreparedMounts | undefined, use: (args: string[]) => Promise<T>,
): Promise<T> {
	let directory: string | undefined;
	let args: string[];
	try {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-sandbox-etc-'));
		const files = { hosts: SANDBOX_HOSTS, nsswitch: SANDBOX_NSSWITCH };
		for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), content, { flag: 'wx', mode: 0o444 });
		args = ['--ro-bind', path.join(directory, 'hosts'), '/etc/hosts', '--ro-bind', path.join(directory, 'nsswitch'), '/etc/nsswitch.conf'];
	} catch (error) {
		if (directory) fs.rmSync(directory, { recursive: true, force: true });
		return preparationFailed('sandbox-etc-unavailable', error);
	}
	try {
		return await use(args);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
}
