import { type DagTask, type RunAuthorizationRecord } from '../policy/contracts.ts';
import { implementationEditsMatch } from '../policy/contracts/implementation-declaration.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { isSecretOrExcludedPath } from '../policy/secret-paths.ts';
import type { GitCliFn } from './git-manager.ts';
import { createRouteGitReader, createRouteTreeLookup } from './route-base-tree.ts';

type Approval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function contains(prefixes: readonly string[], file: string): boolean {
	return prefixes.some(prefix => {
		const clean = prefix.replace(/\/+$/u, '');
		return clean === '.' || clean === file || file.startsWith(`${clean}/`);
	});
}

export function pinnedTaskPathReadable(
	approval: Readonly<Approval>, task: Readonly<DagTask>, file: string, secretPaths: readonly string[],
): boolean {
	return approval.implementationDataScope.readablePaths.includes(file) &&
		contains(approval.allowedPathPrefixes, file) && contains(task.pathPrefixes, file) &&
		!isSecretOrExcludedPath(file, secretPaths);
}

export function assertPinnedTaskCandidate({
	rootDir, gitCli, approval, secretPaths, task, candidateTree,
}: {
	rootDir: string; gitCli?: GitCliFn; approval: Readonly<Approval>; secretPaths: readonly string[];
	task: Readonly<DagTask>; candidateTree: string;
}): void {
	const { taskId, parentTreeSha, implementation } = task;
	const deny = (reason: string): never => {
		throw new SdlcError('POLICY_VIOLATION', 'Pinned task candidate does not match the frozen edit scope', { reason, taskId });
	};
	if (!parentTreeSha || !GIT_SHA.test(parentTreeSha) || !GIT_SHA.test(candidateTree) ||
		!implementation || !implementationEditsMatch(implementation, task.authoredPaths) ||
		!approval.allowedPackages.includes(task.targetPackage)) {
		return deny('CANDIDATE_SCOPE_UNBOUND');
	}
	const read = createRouteGitReader(rootDir, gitCli);
	try {
		for (const tree of new Set([parentTreeSha, candidateTree])) {
			if (read(['cat-file', '-t', tree]).toString('ascii').trim() !== 'tree') return deny('CANDIDATE_NOT_TREE');
		}
		const names = utf8.decode(read([
			'diff-tree', '--no-commit-id', '-r', '-t', '-z', '--name-only', '--no-renames',
			'--no-ext-diff', '--no-textconv', '--ignore-submodules=none', parentTreeSha, candidateTree, '--',
		], PACKET_MAX_BYTES));
		if (names && !names.endsWith('\0')) return deny('CANDIDATE_CHANGE_NOT_DECLARED');
		const changed = new Set(names ? names.slice(0, -1).split('\0') : []);
		const changedEdits = implementation.edits.map(edit => edit.path).filter(file => changed.has(file));
		if ([...changed].some(file => !changedEdits.some(edit => edit === file || edit.startsWith(`${file}/`)))) {
			return deny('CANDIDATE_CHANGE_NOT_DECLARED');
		}
		const before = createRouteTreeLookup(read, parentTreeSha);
		const after = candidateTree === parentTreeSha ? before : createRouteTreeLookup(read, candidateTree);
		for (const edit of implementation.edits) {
			const file = edit.path;
			if (!pinnedTaskPathReadable(approval, task, file, secretPaths)) {
				return deny('CANDIDATE_PATH_NOT_APPROVED');
			}
			const parts = file.split('/');
			for (let length = 1; length < parts.length; length += 1) {
				const parent = parts.slice(0, length).join('/');
				if (![before(parent).kind, after(parent).kind].every(kind => kind === 'directory' || kind === 'absent')) {
					return deny('CANDIDATE_PARENT_NOT_DIRECTORY');
				}
			}
			const original = before(file);
			const current = after(file);
			if (edit.mode === 'create-text') {
				if (original.kind !== 'absent' || (current.kind !== 'absent' &&
					(current.kind !== 'text' || current.mode !== '100644'))) return deny('CANDIDATE_CREATE_NOT_TEXT');
			} else if (original.kind !== 'text' || current.kind !== 'text' || original.mode !== current.mode) {
				return deny('CANDIDATE_REPLACE_NOT_TEXT_OR_MODE_CHANGED');
			}
		}
	} catch (cause) {
		if (cause instanceof SdlcError) throw cause;
		throw new SdlcError('POLICY_VIOLATION', 'Could not verify the immutable pinned task candidate',
			{ reason: 'CANDIDATE_TREE_UNREADABLE', taskId }, { cause });
	}
}
