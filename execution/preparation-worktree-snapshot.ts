import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { relativePathProblem } from '../host/verification-preparation-schema.ts';

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
	return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino &&
		a.mode === b.mode && a.nlink === b.nlink && a.size === b.size &&
		a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function hashFile(file: string, initial: fs.Stats): string {
	const hash = crypto.createHash('sha256');
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		if (!sameFile(initial, fs.fstatSync(fd))) throw new Error('Worktree changed during snapshot');
		const buffer = Buffer.allocUnsafe(64 * 1024);
		let count: number;
		while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
			hash.update(buffer.subarray(0, count));
		}
		if (!sameFile(initial, fs.fstatSync(fd)) || !sameFile(initial, fs.lstatSync(file))) {
			throw new Error('Worktree changed during snapshot');
		}
		return hash.digest('hex');
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Snapshot all worktree entries, including ignored files and empty directories.
 * Filesystem errors and unsupported entries fail closed instead of silently omitting evidence.
 */
export function snapshotPreparationWorktree(root: string, excludedPrefixes: readonly string[]): ReadonlyMap<string, string> {
	const excluded = excludedPrefixes.map((prefix) => {
		if (relativePathProblem(prefix) || /[\0\r\n]/.test(prefix)) {
			throw new Error('Invalid preparation output prefix');
		}
		return prefix.replace(/\/+$/, '');
	});
	const entries = new Map<string, string>();
	const visit = (relative: string): void => {
		if (excluded.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`))) return;
		const absolute = relative ? path.join(root, relative) : root;
		const stat = fs.lstatSync(absolute);
		if (stat.isDirectory()) {
			if (relative) entries.set(relative, `directory:${stat.mode}`);
			for (const name of fs.readdirSync(absolute, { encoding: 'buffer' })) {
				const decoded = name.toString('utf8');
				if (!Buffer.from(decoded).equals(name) || /[\0\r\n]/.test(decoded)) {
					throw new Error('Unsupported worktree filename');
				}
				visit(relative ? `${relative}/${decoded}` : decoded);
			}
		} else if (stat.isSymbolicLink()) {
			entries.set(relative, `symlink:${fs.readlinkSync(absolute, { encoding: 'buffer' }).toString('hex')}`);
		} else if (stat.isFile()) {
			entries.set(relative, `file:${stat.mode}:${stat.nlink}:${hashFile(absolute, stat)}`);
		} else {
			throw new Error('Unsupported worktree entry');
		}
	};
	visit('');
	return entries;
}

export function changedPreparationPaths(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] {
	const paths = new Set([...before.keys(), ...after.keys()]);
	return [...paths].filter((entry) => before.get(entry) !== after.get(entry)).sort();
}
