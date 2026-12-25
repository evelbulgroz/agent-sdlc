import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { claimImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { sha256 } from '../policy/contracts.ts';
import { openPinnedCandidatePublication } from '../workflow/pinned-candidate-publication.ts';

export function verifyCandidatePublication({ runtime, reopened, active, taskId, candidateTree, action, git, predecessor }) {
	const { runId, runtimeRevision } = active;
	const { runtimeStore: store } = runtime;
	const attemptId = 'candidate-attempt';
	const claim = { runId, taskId, attemptId, phase: 'task', inputTree: candidateTree, runtimeRevision };
	const stale = error => error.metadata?.reason === 'STALE_CANDIDATE_REVISION';
	const open = (overrides = {}, id = attemptId) => openPinnedCandidatePublication({ ...runtime, ...overrides }, active, taskId, id);
	const history = () => reopened.database.prepare(`SELECT sequence, tree_sha, edit_path, preimage, postimage
		FROM implementation_candidate_revisions WHERE run_id = ? AND attempt_id = ? ORDER BY sequence`).all(runId, attemptId)
		.map(row => ({ ...row }));
	assert.throws(() => open(), stale);
	claimImplementationAttempt(store, claim, runtime.now());
	const port = open();
	assert.deepEqual(port.readRevision(), action.expectedRevision);
	predecessor.switchSelection();
	try { assert.throws(() => port.invoke(action), stale); }
	finally { predecessor.restoreSelection(); }
	assert.throws(() => store.transaction(() => port.invoke(action)), { code: 'OPERATION_NOT_PERMITTED' });
	store.database.exec('PRAGMA synchronous = NORMAL');
	try { assert.throws(() => port.invoke(action), { code: 'OPERATION_NOT_PERMITTED' }); }
	finally { store.database.exec('PRAGMA synchronous = FULL'); }
	assert.throws(() => port.invoke({ ...action, content: null }), { code: 'INVALID_INPUT' });

	const other = open({ runtimeStore: reopened });
	store.database.exec(`CREATE TEMP TRIGGER fail_candidate BEFORE INSERT ON implementation_candidate_revisions
		WHEN new.sequence > 0 BEGIN SELECT raise(ABORT, 'injected publication failure'); END`);
	try {
		assert.throws(() => port.invoke({ ...action, content: 'export const orphan = true;\n' }), /injected publication failure/);
	} finally { store.database.exec('DROP TRIGGER fail_candidate'); }
	assert.deepEqual(other.readRevision(), action.expectedRevision);
	assert.equal(history().length, 1);
	assert.equal(git(['for-each-ref', `refs/agent-sdlc/candidates/${sha256(runId)}`]).split('\n').length, 2);

	let committed;
	const competing = open({ gitCli(command, args, options) {
		if (!committed && args.includes('hash-object')) committed = other.invoke(action);
		return execFileSync(command, args, options);
	} });
	assert.throws(() => competing.invoke({ ...action, content: 'export const stale = true;\n' }), stale);
	assert.equal(committed.method, 'publish_edit');
	assert.deepEqual(port.readRevision(), committed.proposed);
	assert.throws(() => port.invoke(action), stale);
	assert.equal(git(['write-tree']), candidateTree);
	assert.equal(fs.existsSync(path.join(runtime.rootDir, action.path)), false);
	assert.deepEqual(history(), [
		{ sequence: 0, tree_sha: candidateTree, edit_path: null, preimage: null, postimage: null },
		{ sequence: 1, tree_sha: committed.proposed.treeSha, edit_path: action.path, preimage: null, postimage: committed.postimage },
	]);

	const fresh = new RuntimeStore(store.databasePath);
	let replacement;
	try {
		const resumed = open({ runtimeStore: fresh });
		assert.deepEqual(resumed.readRevision(), committed.proposed);
		replacement = resumed.invoke({ ...action, expectedRevision: committed.proposed,
			expectedBlob: committed.postimage, content: '' });
	} finally { fresh.close(); }
	git(['gc', '--quiet', '--prune=now']);
	assert.equal(other.invoke({ method: 'read_file', expectedRevision: replacement.proposed,
		path: action.path, offset: 0, limitBytes: 32 }).content, '');
	assert.equal(git(['cat-file', '-t', committed.proposed.treeSha]), 'tree');
	const anchor = `refs/agent-sdlc/candidates/${sha256(runId)}/${replacement.proposed.treeSha}`;
	git(['update-ref', '-d', anchor, replacement.proposed.treeSha]);
	assert.throws(() => open(), { code: 'STORE_RECONCILIATION_FAILED' });
	assert.throws(() => port.readRevision(), { code: 'STORE_RECONCILIATION_FAILED' });
	git(['update-ref', anchor, replacement.proposed.treeSha]);
	claimImplementationAttempt(store, { ...claim, attemptId: 'candidate-successor' }, runtime.now());
	assert.throws(() => port.readRevision(), stale);
	assert.deepEqual(open({}, 'candidate-successor').readRevision(), action.expectedRevision);
}
