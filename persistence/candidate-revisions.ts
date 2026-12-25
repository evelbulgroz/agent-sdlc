import { z } from 'zod';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { StoreContext } from './run-ledger.ts';

type Store = Pick<StoreContext, 'database'>;
type Key = { runId: string; attemptId: string };
const oid = z.string().regex(GIT_SHA);
const editRow = z.object({
	sequence: z.number().int().positive(), tree_sha: oid, prior_tree_sha: oid,
	edit_path: ExactImplementationPathSchema, preimage: oid.nullable(), postimage: oid,
});
const headRow = z.object({
	sequence: z.number().int().nonnegative(),
	tree_sha: oid,
	prior_tree_sha: oid.nullable(),
	previous_tree: oid.nullable(),
	scope_digest: z.string().regex(/^[a-f0-9]{64}$/u),
	initial_tree: oid,
	initial_scope: z.string(),
	edit_path: ExactImplementationPathSchema.nullable(),
	preimage: oid.nullable(),
	postimage: oid.nullable(),
});

export function readCandidateHead(store: Store, { runId, attemptId }: Key, scope: string, initialTree: string) {
	const raw = store.database.prepare(`
		SELECT head.*, initial.tree_sha AS initial_tree, initial.scope_digest AS initial_scope,
			previous.tree_sha AS previous_tree
		FROM implementation_candidate_revisions AS head
		LEFT JOIN implementation_candidate_revisions AS initial
			ON (initial.run_id, initial.attempt_id, initial.sequence) = (head.run_id, head.attempt_id, 0)
		LEFT JOIN implementation_candidate_revisions AS previous
			ON (previous.run_id, previous.attempt_id, previous.sequence) = (head.run_id, head.attempt_id, head.sequence - 1)
		WHERE head.run_id = ? AND head.attempt_id = ?
		ORDER BY head.sequence DESC LIMIT 1
	`).get(runId, attemptId);
	if (!raw) return null;
	const row = headRow.safeParse(raw);
	if (!row.success || row.data.initial_scope !== scope || row.data.scope_digest !== scope ||
		row.data.initial_tree !== initialTree || row.data.previous_tree !== row.data.prior_tree_sha ||
		(row.data.sequence > 0 && row.data.previous_tree === null)) {
		throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Candidate journal does not match the authorized attempt');
	}
	return { sequence: row.data.sequence, treeSha: row.data.tree_sha };
}

export function appendCandidateRevision(store: Store, { runId, attemptId }: Key, scope: string,
	revision: { sequence: number; treeSha: string },
	edit?: { before: { sequence: number; treeSha: string }; path: string; preimage: string | null; postimage: string },
): void {
	const result = store.database.prepare(`
		INSERT INTO implementation_candidate_revisions
			(run_id, attempt_id, sequence, scope_digest, tree_sha, prior_tree_sha, edit_path, preimage, postimage)
		SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
		WHERE (? = 0 AND NOT EXISTS (
			SELECT 1 FROM implementation_candidate_revisions WHERE run_id = ? AND attempt_id = ?
		)) OR (? > 0 AND EXISTS (
			SELECT 1 FROM implementation_candidate_revisions WHERE run_id = ? AND attempt_id = ?
			AND sequence = ? - 1 AND tree_sha = ? AND scope_digest = ?
		) AND NOT EXISTS (
			SELECT 1 FROM implementation_candidate_revisions WHERE run_id = ? AND attempt_id = ? AND sequence >= ?
		))
	`).run(runId, attemptId, revision.sequence, scope, revision.treeSha, edit?.before.treeSha ?? null,
		edit?.path ?? null, edit?.preimage ?? null, edit?.postimage ?? null,
		revision.sequence, runId, attemptId, revision.sequence, runId, attemptId, revision.sequence, edit?.before.treeSha ?? null, scope,
		runId, attemptId, revision.sequence);
	if (result.changes !== 1 && result.changes !== 1n) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Candidate revision changed before publication', { reason: 'STALE_CANDIDATE_REVISION' });
	}
}

export function readCandidateEdits(store: Store, { runId, attemptId }: Key, limit: number) {
	const rows = store.database.prepare(`
		SELECT edit.sequence, edit.tree_sha, edit.prior_tree_sha, edit.edit_path, edit.preimage, edit.postimage,
			edit.scope_digest = initial.scope_digest AS matches_scope
		FROM implementation_candidate_revisions AS edit
		JOIN implementation_candidate_revisions AS initial
			ON (initial.run_id, initial.attempt_id, initial.sequence) = (edit.run_id, edit.attempt_id, 0)
		WHERE edit.run_id = ? AND edit.attempt_id = ? AND edit.sequence > 0
		ORDER BY edit.sequence LIMIT ?
	`).all(runId, attemptId, limit);
	const parsed = z.array(editRow.extend({ matches_scope: z.literal(1) })).safeParse(rows);
	if (!parsed.success) throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Candidate edit journal is inconsistent');
	return parsed.data;
}
