import { execFileSync } from 'node:child_process';
import type { TaskSegmentBridgeLease } from '@evelbulgroz/model-usage-govenor';
import { appendCandidateRevision, readCandidateHead } from '../persistence/candidate-revisions.ts';
import { readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import type { RuntimeStore } from '../persistence/runtime-store.ts';
import { readTaskSegmentLease, underTaskSegmentWriter } from '../persistence/task-segment-lease.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { createPinnedCandidateTools, type PinnedToolRevision } from './pinned-candidate-tools.ts';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';
import { readPinnedTaskContext, type PinnedTaskRuntime } from './pinned-task-context.ts';
import { createRouteGitReader } from './route-base-tree.ts';

function stale(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Candidate publication has stale authority', { reason: 'STALE_CANDIDATE_REVISION' });
}

function sameRevision(a: PinnedToolRevision, b: PinnedToolRevision): boolean {
	return a.sequence === b.sequence && a.treeSha === b.treeSha;
}

function candidateAnchor(runtime: PinnedTaskRuntime, runId: string) {
	const git = runtime.gitCli ?? execFileSync;
	const read = createRouteGitReader(runtime.rootDir, git);
	const prefix = `refs/agent-sdlc/candidates/${sha256(runId)}`;
	return (tree: string, create: boolean) => {
		const ref = `${prefix}/${tree}`;
		try {
			const observe = () => read(['for-each-ref', '--format=%(objectname) %(symref)', ref]).toString('ascii');
			let actual = observe();
			if (!actual && create) {
				git('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsync=all',
					'-c', 'core.fsyncMethod=fsync', 'update-ref', '--no-deref', ref, tree, '0'.repeat(40)], {
					cwd: runtime.rootDir, maxBuffer: 8192, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
					env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
				});
				actual = observe();
			}
			if (actual !== `${tree} \n` || read(['cat-file', '-t', tree]).toString('ascii').trim() !== 'tree') {
				throw new Error('Missing or inconsistent candidate tree anchor');
			}
		} catch (cause) {
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Could not verify the retained Git candidate tree', {}, { cause });
		}
	};
}

type PublicationRuntime = PinnedTaskRuntime & { runtimeStore: Pick<RuntimeStore, 'database'> };
type Basis = ReturnType<typeof readPinnedTaskContext>;

function publicationContext(runtime: PublicationRuntime, basis: Basis, attemptId: string) {
	const { task, approval, ref, secretPaths, parentSelectionDigest } = basis;
	const attempt = readLatestTaskImplementationAttempt(runtime.runtimeStore, basis.state.runId, task.taskId)?.input;
	if (attempt?.attemptId !== attemptId || attempt.runtimeRevision !== basis.state.runtimeRevision) return stale();
	const scope = sha256({ attempt, approval, ref, task, secretPaths, parentSelectionDigest });
	return { basis, scope, initialTree: attempt.inputTree };
}

export function readRetainedPinnedCandidate(runtime: PublicationRuntime, basis: Basis, attemptId: string) {
	const { scope, initialTree } = publicationContext(runtime, basis, attemptId);
	const key = { runId: basis.state.runId, attemptId };
	const head = readCandidateHead(runtime.runtimeStore, key, scope, initialTree);
	if (!head) return stale();
	candidateAnchor(runtime, key.runId)(head.treeSha, false);
	return head;
}

export function openPinnedCandidatePublication(
	runtime: PublicationRuntime,
	snapshot: Readonly<RuntimeState>, taskId: string, attemptId: string,
	{ requireExisting = false }: { requireExisting?: boolean } = {},
) {
	const store = runtime.runtimeStore;
	const key = { runId: snapshot.runId, attemptId };
	const anchor = candidateAnchor(runtime, key.runId);
	const transaction = <T>(action: () => T): T => {
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Candidate publication requires its own fully synchronized transaction');
		}
		return store.transaction(action);
	};
	const context = () => publicationContext(runtime, readPinnedTaskContext(runtime, snapshot, taskId), attemptId);
	const initial = transaction(() => {
		const ctx = context();
		const existing = readCandidateHead(store, key, ctx.scope, ctx.initialTree);
		const held = readTaskSegmentLease(runtime.rootDir, key.runId);
		const recovering = held && (held.status !== 'drained' || held.lease.attemptId === attemptId || held.lease.taskId === taskId);
		if (!existing && (requireExisting || recovering)) {
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Candidate journal is missing during bridge recovery');
		}
		const head = existing ?? { sequence: 0, treeSha: ctx.initialTree };
		const { approval, task, secretPaths } = ctx.basis;
		assertPinnedTaskCandidate({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, approval, task, secretPaths, candidateTree: head.treeSha });
		anchor(head.treeSha, !existing);
		if (context().scope !== ctx.scope) return stale();
		if (!existing) appendCandidateRevision(store, key, ctx.scope, head);
		return ctx;
	});

	const readHead = () => {
		if (context().scope !== initial.scope) return stale();
		const head = readCandidateHead(store, key, initial.scope, initial.initialTree);
		if (!head) throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Candidate journal disappeared');
		anchor(head.treeSha, false);
		return head;
	};
	const { approval, task, secretPaths } = initial.basis;
	const stage = createPinnedCandidateTools({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, approval, task, secretPaths });
	const observe = (input: unknown) => {
		const before = transaction(readHead);
		return { before, result: stage(before, input) };
	};
	const publish = ({ before, result }: ReturnType<typeof observe>) => transaction(() => {
		if (!sameRevision(readHead(), before)) return stale();
		if (result.method !== 'propose_edit') return result;
		// Retain objects before committing the journal. An orphan ref cannot authorize an edit.
		anchor(result.proposed.treeSha, true);
		if (context().scope !== initial.scope) return stale();
		appendCandidateRevision(store, key, initial.scope, result.proposed, result);
		return { ...result, method: 'publish_edit' as const };
	});
	return {
		readRevision: () => transaction(readHead),
		invoke(input: unknown, lease?: TaskSegmentBridgeLease) {
			if (lease && (lease.taskId !== taskId || lease.attemptId !== attemptId)) return stale();
			if (lease) return underTaskSegmentWriter(runtime.rootDir, key.runId, lease, () => publish(observe(input)));
			const staged = observe(input);
			return underTaskSegmentWriter(runtime.rootDir, key.runId, undefined, () => publish(staged));
		},
	};
}
