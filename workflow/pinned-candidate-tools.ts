import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import type { GitCliFn } from './git-manager.ts';
import { assertPinnedTaskCandidate, pinnedTaskPathReadable } from './pinned-task-candidate.ts';
import { readPinnedTaskContext, type PinnedTaskRuntime } from './pinned-task-context.ts';
import { createRouteGitReader, readRouteTreeEntry } from './route-base-tree.ts';

export const pinnedToolRevisionSchema = z.strictObject({ sequence: z.number().int().nonnegative(), treeSha: z.string().regex(GIT_SHA) }).readonly();
const revision = pinnedToolRevisionSchema;
export type PinnedToolRevision = z.infer<typeof revision>;
const exactPath = ExactImplementationPathSchema;
const page = { expectedRevision: revision, offset: z.number().int().nonnegative() };
export const pinnedCandidateToolArguments = {
	list_paths: z.strictObject({ ...page, limit: z.number().int().min(1).max(64) }),
	read_file: z.strictObject({ ...page, path: exactPath, limitBytes: z.number().int().min(1).max(65536) }),
	propose_edit: z.strictObject({ expectedRevision: revision, path: exactPath,
		expectedBlob: z.string().regex(GIT_SHA).nullable(), content: z.string().max(PACKET_MAX_BYTES) }),
};
const requests = z.discriminatedUnion('method', [
	pinnedCandidateToolArguments.list_paths.extend({ method: z.literal('list_paths') }),
	pinnedCandidateToolArguments.read_file.extend({ method: z.literal('read_file') }),
	pinnedCandidateToolArguments.propose_edit.extend({ method: z.literal('propose_edit') }),
]);
const LIST_OUTPUT_BYTES = 16_384;

function deny(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned candidate tool request is not authorized', { reason });
}

function badRequest(reason: string): never {
	throw new SdlcError('INVALID_INPUT', 'Invalid pinned candidate tool arguments', { reason });
}

function resultId(output: Buffer | string): string {
	const id = output.toString().trim();
	if (!GIT_SHA.test(id)) throw new Error('Invalid Git object ID');
	return id;
}

function stageText({
	rootDir, gitCli, treeSha, file, content, mode,
}: {
	rootDir: string; gitCli: GitCliFn; treeSha: string; file: string; content: Buffer; mode: '100644' | '100755';
}) {
	const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-index-'));
	const index = path.join(privateDir, 'index');
	const git = (args: readonly string[], input?: Buffer | string) => gitCli('git', [
		'--no-replace-objects', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.splitIndex=false',
		'-c', 'core.sparseCheckout=false', '-c', 'index.sparse=false', '-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync', ...args,
	], {
		cwd: rootDir, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 8192, timeout: 5000,
		env: { ...process.env, GIT_INDEX_FILE: index, GIT_NO_LAZY_FETCH: '1' },
	});
	try {
		git(['read-tree', treeSha]);
		const blobSha = resultId(git(['hash-object', '-w', '--no-filters', '--stdin'], content));
		git(['update-index', '-z', '--index-info'], `${mode} ${blobSha}\t${file}\0`);
		return { treeSha: resultId(git(['write-tree'])), blobSha };
	} finally {
		fs.rmSync(`${index}.lock`, { force: true });
		fs.rmSync(index, { force: true });
		fs.rmdirSync(privateDir);
	}
}

function pageText(content: string, offset: number, limitBytes: number) {
	const bytes = Buffer.from(content, 'utf8');
	const continuation = (index: number) => index < bytes.length && (bytes[index] & 0xc0) === 0x80;
	if (offset > bytes.length || continuation(offset)) badRequest('INVALID_PAGE_OFFSET');
	let end = Math.min(offset + limitBytes, bytes.length);
	while (continuation(end)) end -= 1;
	if (end === offset && offset < bytes.length) badRequest('PAGE_TOO_SMALL_FOR_CHARACTER');
	return { content: bytes.subarray(offset, end).toString('utf8'), nextOffset: end < bytes.length ? end : null };
}

// Proposals can create Git objects but do not advance the caller's lease revision.
export function createPinnedCandidateTools({
	rootDir, gitCli = execFileSync, approval, secretPaths, task,
}: Omit<Parameters<typeof assertPinnedTaskCandidate>[0], 'candidateTree'>) {
	const scope = structuredClone({ approval, secretPaths, task });
	const edits = new Map(scope.task.implementation?.edits.map(edit => [edit.path, edit.mode]));
	const allowedPaths = scope.approval.implementationDataScope.readablePaths.filter(file =>
		exactPath.safeParse(file).success && pinnedTaskPathReadable(scope.approval, scope.task, file, scope.secretPaths));
	const allowed = new Set(allowedPaths);
	const read = createRouteGitReader(rootDir, gitCli);
	const assertCandidate = (candidateTree: string) => assertPinnedTaskCandidate({ rootDir, gitCli, ...scope, candidateTree });
	return (current: Readonly<PinnedToolRevision>, input: unknown) => {
		const parsed = requests.safeParse(input);
		if (!parsed.success) return badRequest('INVALID_TOOL_REQUEST');
		const action = parsed.data;
		const basis = revision.safeParse(current);
		if (!basis.success || basis.data.sequence !== action.expectedRevision.sequence ||
			basis.data.treeSha !== action.expectedRevision.treeSha) return deny('STALE_CANDIDATE_REVISION');
		const { treeSha, sequence } = basis.data;
		if (action.method !== 'list_paths' && !allowed.has(action.path)) return deny('PATH_NOT_APPROVED');
		if (action.method === 'propose_edit' && !edits.has(action.path)) return deny('EDIT_NOT_DECLARED');
		assertCandidate(treeSha);
		if (action.method === 'list_paths') {
			if (action.offset > allowedPaths.length) return badRequest('INVALID_PAGE_OFFSET');
			const paths: string[] = [];
			let next = action.offset;
			let bytes = 2;
			while (next < allowedPaths.length && paths.length < action.limit) {
				const file = allowedPaths[next];
				const size = Buffer.byteLength(JSON.stringify(file), 'utf8') + 1;
				if (bytes + size > LIST_OUTPUT_BYTES) break;
				paths.push(file);
				next += 1;
				bytes += size;
			}

			return { method: action.method, revision: basis.data, paths, nextOffset: next < allowedPaths.length ? next : null };
		}
		try {
			const file = readRouteTreeEntry(read, treeSha, action.path);
			const absent = file.kind === 'absent' && edits.get(action.path) === 'create-text';
			if (file.kind !== 'text' && !absent) return deny('FILE_NOT_BOUNDED_TEXT');
			if (action.method === 'read_file') {
				if (file.kind === 'text') assertAuthoritativeInputSafe(file.content, 'Pinned source');
				return { method: action.method, revision: basis.data, path: action.path,
					blobSha: file.kind === 'text' ? file.blobSha : null,
					...pageText(file.kind === 'text' ? file.content : '', action.offset, action.limitBytes) };
			}
			const preimage = file.kind === 'text' ? file.blobSha : null;
			if (preimage !== action.expectedBlob) return deny('STALE_FILE_PREIMAGE');
			if (sequence === Number.MAX_SAFE_INTEGER) return deny('CANDIDATE_SEQUENCE_EXHAUSTED');
			const bytes = Buffer.from(action.content, 'utf8');
			if (bytes.length > PACKET_MAX_BYTES || bytes.toString('utf8') !== action.content ||
				/[\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(action.content)) return badRequest('EDIT_NOT_BOUNDED_TEXT');
			assertAuthoritativeInputSafe(action.content, 'Pinned edit');
			if (file.kind === 'text' && file.content === action.content) return deny('EDIT_HAS_NO_CHANGE');
			const staged = stageText({ rootDir, gitCli, treeSha, file: action.path, content: bytes,
				mode: file.kind === 'text' ? file.mode : '100644' });
			assertCandidate(staged.treeSha);
			return { method: action.method, path: action.path, before: basis.data,
				proposed: { treeSha: staged.treeSha, sequence: sequence + 1 }, preimage, postimage: staged.blobSha };
		} catch (cause) {
			if (cause instanceof SdlcError) throw cause;
			throw new SdlcError('POLICY_VIOLATION', 'Could not stage or read the pinned candidate tree', {}, { cause });
		}
	};
}

export function createRegisteredCandidateToolPort(
	runtime: PinnedTaskRuntime, snapshot: Readonly<RuntimeState>, taskId: string,
	readRevision: () => Readonly<PinnedToolRevision>,
) {
	const context = () => readPinnedTaskContext(runtime, snapshot, taskId);
	const binding = (value: ReturnType<typeof context>) => sha256({
		ref: value.ref, task: value.task, secretPaths: value.secretPaths, parentSelectionDigest: value.parentSelectionDigest,
	});
	const scope = binding(context());
	return (input: unknown) => {
		const basis = context();
		if (binding(basis) !== scope) deny('STALE_CANDIDATE_REVISION');
		const { approval, task, secretPaths } = basis;
		const observed = revision.safeParse(readRevision());
		if (!observed.success) deny('STALE_CANDIDATE_REVISION');
		const initial = observed.data;
		const result = createPinnedCandidateTools({ rootDir: runtime.rootDir, gitCli: runtime.gitCli,
			approval, task, secretPaths })(initial, input);
		const latest = revision.safeParse(readRevision());
		if (!latest.success || latest.data.sequence !== initial.sequence || latest.data.treeSha !== initial.treeSha ||
			binding(context()) !== scope) deny('STALE_CANDIDATE_REVISION');
		return result;
	};
}
