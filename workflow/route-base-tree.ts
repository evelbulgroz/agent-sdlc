import { execFileSync } from 'node:child_process';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import type { GitCliFn } from './git-manager.ts';

type NonTextEntry = 'absent' | 'directory' | 'non-text' | 'oversize' | 'unsupported';
type TextEntry = { kind: 'text'; mode: '100644' | '100755' };
type Entry = { kind: NonTextEntry } | TextEntry;
type ReadEntry = { kind: NonTextEntry } | (TextEntry & { content: string; blobSha: string });
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function createRouteGitReader(rootDir: string, gitCli: GitCliFn = execFileSync) {
	return (args: readonly string[], maxBuffer = 8192): Buffer => {
		const result = gitCli('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
			cwd: rootDir, maxBuffer, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
			env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
		});
		return Buffer.isBuffer(result) ? result : Buffer.from(result);
	};
}

export function createRouteBaseTree(rootDir: string, commit: string, gitCli: GitCliFn = execFileSync) {
	const read = createRouteGitReader(rootDir, gitCli);
	try {
		if (!GIT_SHA.test(commit) || read(['cat-file', '-t', commit]).toString('ascii').trim() !== 'commit') {
			throw new Error('Expected a commit object');
		}
	} catch (cause) {
		throw new SdlcError('TASK_PLAN_INVALID', 'Route eligibility requires the approved base commit', { reason: 'BASE_NOT_COMMIT' }, { cause });
	}
	const lookup = createRouteTreeLookup(read, commit);
	return (file: string) => {
		if (!ExactImplementationPathSchema.safeParse(file).success) {
			throw new SdlcError('TASK_PLAN_INVALID', 'Route tree lookup requires a canonical exact path', { reason: 'INVALID_TREE_PATH' });
		}
		try {
			return lookup(file).kind;
		} catch (cause) {
			throw new SdlcError('TASK_PLAN_INVALID', 'Could not establish the approved base tree entry', {
				reason: 'BASE_TREE_UNREADABLE', path: file,
			}, { cause });
		}
	};
}

export function createRouteTreeLookup(read: ReturnType<typeof createRouteGitReader>, tree: string) {
	if (!GIT_SHA.test(tree)) throw new Error('Expected an immutable Git object ID');
	const entries = new Map<string, Entry>();
	return (file: string): Entry => {
		if (!ExactImplementationPathSchema.safeParse(file).success) throw new Error('Invalid exact Git tree path');
		const known = entries.get(file);
		if (known) return known;
		const result = readRouteTreeEntry(read, tree, file);
		const entry = result.kind === 'text' ? { kind: 'text' as const, mode: result.mode } : result;
		entries.set(file, entry);
		return entry;
	};
}

export function readRouteTreeEntry(read: ReturnType<typeof createRouteGitReader>, tree: string, file: string): ReadEntry {
	if (!GIT_SHA.test(tree) || !ExactImplementationPathSchema.safeParse(file).success) {
		throw new Error('Invalid exact Git tree lookup');
	}
	const raw = UTF8.decode(read(['ls-tree', '-z', '-l', tree, '--', file]));
	if (!raw) return { kind: 'absent' };
	const match = /^([0-7]{6}) (blob|tree|commit) ([a-f0-9]{40}) +([0-9]+|-)\t([^\0]+)\0$/u.exec(raw);
	if (!match || match[5] !== file) throw new Error('Unexpected Git tree output for exact path');
	const [, mode, kind, oid, rawSize] = match;
	if (mode === '040000' && kind === 'tree') return { kind: 'directory' };
	if ((mode !== '100644' && mode !== '100755') || kind !== 'blob') return { kind: 'unsupported' };
	const size = Number(rawSize);
	if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid Git blob size');
	if (size > PACKET_MAX_BYTES) return { kind: 'oversize' };
	const bytes = read(['cat-file', 'blob', oid], Math.max(1, size));
	if (bytes.byteLength !== size) throw new Error('Git blob bytes differ from tree size');
	try {
		const content = UTF8.decode(bytes);
		return /[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(content) ? { kind: 'non-text' } : { kind: 'text', mode, content, blobSha: oid };
	} catch {
		return { kind: 'non-text' };
	}
}
