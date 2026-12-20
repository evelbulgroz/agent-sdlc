import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import type { GitCliFn } from './git-manager.ts';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 12_000;
const gitEnv = {
	PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
};

/** Read host objects without working-tree filters, ambient Git overrides or remote fetching. */
export function createPilotHostGit(rootDir: string): GitCliFn {
	const root = fs.realpathSync(rootDir);
	const git: GitCliFn = (command, args, options) => {
		if (command !== 'git') throw new TypeError('Expected Git host object access');
		const input = typeof options?.input === 'string' ? options.input : undefined;
		return execFileSync('/usr/bin/git', ['--no-replace-objects', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', ...args], {
			cwd: root, env: gitEnv, timeout: 15_000,
			maxBuffer: typeof options?.maxBuffer === 'number' ? options.maxBuffer : 2 * 1024 * 1024,
			input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
		});
	};
	const found = Buffer.from(git('git', ['rev-parse', '--show-toplevel'])).toString().trimEnd();
	if (found !== root) throw new TypeError('Expected the host repository root');
	return git;
}

function isTreePath(file: string) {
	return file.length <= 2048 && !/[\u0000-\u001f\u007f\\]/u.test(file) && file.split('/').every(part =>
		part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

type Entry = { mode: string; oid: string; size: number; file: string };

function parseListing(output: Buffer) {
	const records = decoder.decode(output).split('\0');
	if (records.pop() !== '' || !records.length || records.length > MAX_FILES) throw new TypeError('Invalid pilot tree size');
	const entries = new Map<string, Entry>();
	const dirs = new Set<string>();
	const blobs = new Map<string, number>();
	let total = 0;
	for (const record of records) {
		const match = /^(100644|100755|120000) blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/u.exec(record);
		if (!match) throw new TypeError('Unsupported pilot tree entry');
		const [, mode = '', oid = '', sizeText = '', file = ''] = match;
		const size = Number(sizeText);
		if (!isTreePath(file) || entries.has(file) || !Number.isSafeInteger(size) ||
			size > MAX_TREE_BYTES - total || (mode === '120000' && size > 2048) ||
			(blobs.has(oid) && blobs.get(oid) !== size)) throw new TypeError('Invalid pilot tree entry');
		total += size;
		entries.set(file, { mode, oid, size, file });
		blobs.set(oid, size);
		for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) dirs.add(dir);
	}
	if ([...dirs].some(dir => entries.has(dir))) throw new TypeError('Pilot tree has overlapping entries');
	return { entries, dirs, blobs };
}

export function readPilotCandidateTree(git: GitCliFn, baseCommitSha: string) {
	if (!GIT_SHA.test(baseCommitSha)) throw new TypeError('Expected the full pilot base SHA');
	const read = (command: string[], options?: Record<string, unknown>) =>
		Buffer.from(git('git', ['--no-replace-objects', '--literal-pathspecs', ...command], options));
	if (read(['cat-file', '-t', baseCommitSha]).toString().trimEnd() !== 'commit') throw new TypeError('Expected the pilot base commit');
	const { entries, dirs, blobs } = parseListing(read(['ls-tree', '-r', '-l', '-z', '--full-tree', baseCommitSha]));
	const payload = read(['cat-file', '--batch'], {
		input: `${[...blobs.keys()].join('\n')}\n`, maxBuffer: MAX_TREE_BYTES + MAX_FILES * 64,
	});
	const data = new Map<string, Buffer>();
	let offset = 0;
	for (const [oid, size] of blobs) {
		const header = Buffer.from(`${oid} blob ${size}\n`);
		const start = offset + header.length;
		const end = start + size;
		if (!payload.subarray(offset, start).equals(header) || payload[end] !== 10) {
			throw new TypeError('Invalid pilot Git object stream');
		}
		data.set(oid, payload.subarray(start, end));
		offset = end + 1;
	}
	if (offset !== payload.length) throw new TypeError('Unexpected trailing pilot Git objects');
	const bytes = (entry?: Entry) => {
		const blob = entry && data.get(entry.oid);
		if (!blob) throw new TypeError('Missing pilot base file');
		return blob;
	};
	const links = [...entries.values()].flatMap(entry => {
		if (entry.mode !== '120000') return [];
		const target = decoder.decode(bytes(entry));
		const parent = path.posix.dirname(entry.file);
		const resolved = path.posix.join(parent, target);
		if (!isTreePath(resolved) || !target || path.posix.isAbsolute(target) ||
			path.posix.relative(parent, resolved) !== target ||
			(!dirs.has(resolved) && (!entries.has(resolved) || entries.get(resolved)?.mode === '120000'))) {
			throw new TypeError('Pilot tree symlink does not point directly to a contained base file or directory');
		}
		return [{ file: entry.file, target }];
	});

	return {
		readFile(file: string) {
			const entry = entries.get(file);
			if (entry?.mode !== '100644' && entry?.mode !== '100755') throw new TypeError('Expected a regular pilot base file');
			return Buffer.from(bytes(entry));
		},
		materialize(dir: string, replacements: ReadonlyMap<string, string> = new Map()) {
			fs.mkdirSync(dir, { mode: 0o700 });
			for (const entry of entries.values()) {
				if (entry.mode === '120000') continue;
				const file = path.join(dir, entry.file);
				fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
				const mode = entry.mode === '100755' ? 0o700 : 0o600;
				fs.writeFileSync(file, replacements.get(entry.file) ?? bytes(entry), { flag: 'wx', mode });
				fs.chmodSync(file, mode);
			}
			for (const { file, target } of links) {
				const link = path.join(dir, file);
				fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
				fs.symlinkSync(target, link);
			}
		},
	};
}
