import fs from 'node:fs';
import path from 'node:path';
import { assertEvidenceDirectory, hashEvidenceBytes, readEvidenceFile } from '../host/evidence-files.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { isSecretOrExcludedPath } from '../policy/secret-paths.ts';
import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';
import { createRouteGitReader } from './route-base-tree.ts';

const MAX_TREE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true });
const privateNames = /^(?:\.git|\.agent-sdlc|\.npmrc|\.netrc|\.pypirc|\.ssh|\.aws)$/iu;

type SnapshotFile = { path: string; mode: number; size: number; hash: string };
type SelectedBlob = { file: string; oid: string; size: number; permissions: number };

function readBlobBatch(rootDir: string, gitCli: GitCliFn, oids: readonly string[]): Map<string, Buffer> {
	const raw = gitCli('git', ['--no-replace-objects', 'cat-file', '--batch'], {
		cwd: rootDir,
		input: `${oids.join('\n')}\n`,
		maxBuffer: MAX_SOURCE_BYTES + (1024 * 1024),
		timeout: 20_000,
		stdio: ['pipe', 'pipe', 'pipe'],
		env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
	});
	const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
	const blobs = new Map<string, Buffer>();
	let offset = 0;
	for (const oid of oids) {
		const headerEnd = buffer.indexOf(0x0a, offset);
		if (headerEnd < 0) throw new Error('Incomplete candidate blob');
		const match = /^([a-f0-9]{40}) blob ([0-9]+)$/u.exec(buffer.toString('ascii', offset, headerEnd));
		const size = match ? Number(match[2]) : Number.NaN;
		const start = headerEnd + 1;
		const end = start + size;
		if (!match || match[1] !== oid || !Number.isSafeInteger(size) || end >= buffer.length || buffer[end] !== 0x0a) {
			throw new Error('Inconsistent candidate blob');
		}
		blobs.set(oid, buffer.subarray(start, end));
		offset = end + 1;
	}
	if (offset !== buffer.length) throw new Error('Inconsistent candidate blob');
	return blobs;
}

export function writePinnedCheckSnapshot(
	rootDir: string, gitCli: GitCliFn, tree: string, target: string | null, secretPaths: readonly string[], signal: AbortSignal,
): SnapshotFile[] {
	const read = createRouteGitReader(rootDir, gitCli);
	const files: SnapshotFile[] = [];
	try {
		const listing = decoder.decode(read(['ls-tree', '-r', '-z', '-l', tree], MAX_TREE_BYTES));
		if (listing && !listing.endsWith('\0')) throw new Error('Incomplete candidate listing');
		const selected: SelectedBlob[] = [];
		let total = 0;
		for (const entry of listing ? listing.slice(0, -1).split('\0') : []) {
			signal.throwIfAborted();
			const match = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40}) +([0-9]+|-)\t(.+)$/u.exec(entry);
			if (!match) throw new Error('Invalid candidate entry');
			const [, mode, kind, oid, sizeText, file] = match;
			if (isSecretOrExcludedPath(file, secretPaths) || file.split('/').some(part => privateNames.test(part))) continue;
			// A symlink is omitted and never followed. A required path that is a symlink stays absent.
			if (mode === '120000') {
				if (kind !== 'blob') throw new Error('Unsupported candidate entry');
				continue;
			}
			if (!ExactImplementationPathSchema.safeParse(file).success || kind !== 'blob' ||
				(mode !== '100644' && mode !== '100755')) throw new Error('Unsupported candidate entry');
			const size = Number(sizeText);
			total += size;
			if (!Number.isSafeInteger(size) || total > MAX_SOURCE_BYTES) throw new Error('Candidate snapshot exceeds byte limit');
			selected.push({ file, oid, size, permissions: mode === '100755' ? 0o700 : 0o600 });
		}
		const blobs = selected.length === 0 ? new Map<string, Buffer>() :
			readBlobBatch(rootDir, gitCli, [...new Set(selected.map(entry => entry.oid))]);
		for (const entry of selected) {
			signal.throwIfAborted();
			const bytes = blobs.get(entry.oid);
			if (!bytes || bytes.byteLength !== entry.size) throw new Error('Inconsistent candidate blob');
			files.push({ path: entry.file, mode: entry.permissions, size: entry.size, hash: hashEvidenceBytes(bytes) });
			if (target !== null) {
				const destination = path.join(target, entry.file);
				fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
				fs.writeFileSync(destination, bytes, { flag: 'wx', mode: entry.permissions });
			}
		}
		return files;
	} catch (cause) {
		throw new SdlcError('POLICY_VIOLATION', 'Could not materialize the bounded named-check snapshot', {}, { cause });
	}
}

export function assertPinnedSnapshotFiles(root: string, manifest: readonly SnapshotFile[], signal: AbortSignal) {
	assertEvidenceDirectory(root);
	const files = new Map(manifest.map(file => [file.path, file]));
	const directories = new Set<string>();
	for (const file of files.keys()) {
		for (let dir = path.posix.dirname(file); dir !== '.' && !directories.has(dir); dir = path.posix.dirname(dir)) {
			directories.add(dir);
		}
	}
	const changed = () => { throw new Error('candidate-source-or-preparation-changed'); };
	const visit = (relative: string) => {
		const entries = fs.opendirSync(path.join(root, relative));
		try {
			for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
				signal.throwIfAborted();
				const name = path.posix.join(relative, entry.name);
				if (entry.isDirectory() && directories.delete(name)) {
					visit(name);
					continue;
				}
				const expected = files.get(name);
				if (!entry.isFile() || !expected) return changed();
				const stat = fs.lstatSync(path.join(root, name));
				if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== expected.mode ||
					stat.size !== expected.size || hashEvidenceBytes(readEvidenceFile(root, name, expected.size)) !== expected.hash) {
					return changed();
				}
				files.delete(name);
			}
		} finally { entries.closeSync(); }
	};
	visit('');
	if (files.size || directories.size) changed();
}
