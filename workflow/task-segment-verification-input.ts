import { createHash } from 'node:crypto';
import { taskSegmentLeaseDigest, type TaskSegmentBridgeLease } from '@evelbulgroz/model-usage-govenor';
import { z } from 'zod';
import { readCandidateEdits } from '../persistence/candidate-revisions.ts';
import { readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { GIT_SHA, HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { openPinnedCandidatePublication, readRetainedPinnedCandidate } from './pinned-candidate-publication.ts';
import { pinnedToolRevisionSchema, type PinnedToolRevision } from './pinned-candidate-tools.ts';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';
import { readPinnedTaskContext, readSelectedPinnedTaskContext } from './pinned-task-context.ts';
import { createRouteGitReader, readRouteTreeEntry } from './route-base-tree.ts';
import { taskSegmentRevisionDigest } from './task-segment-candidate-port.ts';

type Runtime = Parameters<typeof openPinnedCandidatePublication>[0];
type Snapshot = Parameters<typeof openPinnedCandidatePublication>[1];
const oid = z.string().regex(GIT_SHA);
const digest = z.string().regex(HASH_PATTERN);
const record = z.strictObject({
	kind: z.literal('registered-segment-verification-input'), schemaVersion: z.literal('1.0.0'),
	taskId: z.string(), operationId: z.string(), attemptId: z.string(), leaseDigest: digest,
	stateHash: digest, scopeDigest: digest, requestHash: digest, evidenceDigest: digest, processDigest: digest,
	parentTreeSha: oid, candidate: pinnedToolRevisionSchema, patchHash: digest,
	changedPaths: z.array(ExactImplementationPathSchema), retainedEditsDigest: digest,
});
const MAX_PATCH = 1024 * 1024;
const MAX_EDITS = 1024;
const eventKey = (lease: TaskSegmentBridgeLease) => `registered-segment-verification:${lease.operationId}`;
const requestKey = (lease: TaskSegmentBridgeLease) => `registered-segment:${lease.operationId}`;

function deny(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'No current verified segment candidate is available for independent verification');
}

function derive(runtime: Runtime, snapshot: Snapshot, lease: TaskSegmentBridgeLease, candidate: PinnedToolRevision,
	basis: ReturnType<typeof readPinnedTaskContext>,
) {
	const { runtimeStore: store, rootDir, gitCli } = runtime;
	const { runId } = snapshot;
	const local = readTaskSegmentLease(rootDir, runId);
	const leaseDigest = taskSegmentLeaseDigest(lease);
	if (local?.status !== 'drained' || taskSegmentLeaseDigest(local.lease) !== leaseDigest ||
		local.acknowledgement.finalRevision !== taskSegmentRevisionDigest(lease, candidate) ||
		local.acknowledgement.fenceSequence !== candidate.sequence + 1 ||
		candidate.sequence > MAX_EDITS) return deny();
	const { task, approval, secretPaths, parentSelectionDigest } = basis;
	const scopeDigest = sha256({ task, secretPaths, parentSelectionDigest });
	const stateHash = sha256(snapshot);
	const requests = store.listEvents(runId).filter(event => event.causalId === requestKey(lease));
	const [intent] = requests;
	const parsed = z.object({ kind: z.literal('registered-task-segment'), requestHash: digest, leaseDigest: digest,
		stateHash: digest, scopeDigest: digest, bindingDigest: digest }).safeParse(intent?.payload);
	if (requests.length !== 1 || intent.eventType !== 'MODEL_OPERATION_REQUESTED' || sha256(intent.payload) !== intent.inputHash ||
		intent.runtimeRevision !== snapshot.runtimeRevision || !parsed.success || parsed.data.leaseDigest !== leaseDigest ||
		parsed.data.stateHash !== stateHash || parsed.data.scopeDigest !== scopeDigest || parsed.data.bindingDigest !== basis.ref.digest) return deny();
	const attempt = readLatestTaskImplementationAttempt(store, runId, lease.taskId)?.input;
	if (attempt?.attemptId !== lease.attemptId || attempt.taskId !== lease.taskId ||
		attempt.runtimeRevision !== snapshot.runtimeRevision || attempt.inputTree !== task.parentTreeSha) return deny();
	const initial = attempt.inputTree;
	if (taskSegmentRevisionDigest(lease, { sequence: 0, treeSha: initial }) !== lease.initialRevision) return deny();
	assertPinnedTaskCandidate({ rootDir, gitCli, approval, task, secretPaths, candidateTree: candidate.treeSha });
	const read = createRouteGitReader(rootDir, gitCli);
	const diff = (from: string, to: string, args: string[]) => read([
		'diff-tree', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '--no-renames',
		'--ignore-submodules=none', '--no-color', '-O/dev/null', ...args, from, to, '--',
	], MAX_PATCH);
	const history = readCandidateEdits(store, { runId, attemptId: lease.attemptId }, MAX_EDITS + 1);
	if (history.length !== candidate.sequence) return deny();
	const declared = new Set(task.implementation.edits.map(edit => edit.path));
	const lastEdit = new Map<string, (typeof history)[number]>();
	let previous = initial;
	for (const [index, edit] of history.entries()) {
		if (edit.sequence !== index + 1 || edit.prior_tree_sha !== previous || !declared.has(edit.edit_path) ||
			!diff(previous, edit.tree_sha, ['-z', '--name-only']).equals(Buffer.from(`${edit.edit_path}\0`))) return deny();
		const before = readRouteTreeEntry(read, previous, edit.edit_path);
		const after = readRouteTreeEntry(read, edit.tree_sha, edit.edit_path);
		if (after.kind !== 'text' || after.blobSha !== edit.postimage ||
			(before.kind === 'text' ? before.blobSha !== edit.preimage || before.mode !== after.mode :
				before.kind !== 'absent' || edit.preimage !== null || after.mode !== '100644')) return deny();
		previous = edit.tree_sha;
		lastEdit.set(edit.edit_path, edit);
	}
	if (previous !== candidate.treeSha) return deny();
	const names = diff(initial, candidate.treeSha, ['-z', '--name-only']);
	const changedPaths = names.length ? names.toString('utf8').slice(0, -1).split('\0') : [];
	const retainedEdits = changedPaths.map(file => {
		const entry = lastEdit.get(file);
		if (!entry) return deny();
		return { path: file, sequence: entry.sequence, blobSha: entry.postimage,
			origin: { kind: 'model', operationId: lease.operationId, attemptId: lease.attemptId } };
	});
	const patch = diff(initial, candidate.treeSha, ['-p', '--binary']);
	const fields = {
		taskId: lease.taskId, operationId: lease.operationId, attemptId: lease.attemptId, leaseDigest, scopeDigest,
		stateHash, requestHash: parsed.data.requestHash, parentTreeSha: initial, candidate, changedPaths,
		patchHash: createHash('sha256').update(patch).digest('hex'), retainedEditsDigest: sha256(retainedEdits),
	};
	return { fields, patch, retainedEdits };
}

type SegmentEvidence = {
	closure: { processDigest: string } | null;
	synthetic?: unknown;
	actualRouteId?: unknown;
	identity?: { canonicalVendor?: unknown; model?: unknown } | null;
};

function recordHostedSegment(runtime: Runtime, snapshot: Snapshot, lease: TaskSegmentBridgeLease,
	evidence: SegmentEvidence, evidenceDigest: string,
) {
	const model = evidence.identity?.model;
	const provider = evidence.identity?.canonicalVendor;
	const routeId = evidence.actualRouteId;
	if (typeof routeId !== 'string' || !routeId || typeof provider !== 'string' || !provider ||
		typeof model !== 'string' || !model) return deny();
	const outputArtifact = runtime.artifactStore.writeJson('model-proposal', {
		kind: 'model-proposal', operationId: lease.operationId, evidenceDigest,
	});
	runtime.runtimeStore.recordModelOperation({
		operationId: lease.operationId, runId: snapshot.runId, synthetic: evidence.synthetic === true,
		status: 'succeeded', outputArtifact, usageRecordIds: [], taskId: lease.taskId, roleId: 'implementer',
		routeId, provider, modelId: model, now: runtime.now(),
	});
}

export function recordSegmentVerificationInput(runtime: Runtime, snapshot: Snapshot, lease: TaskSegmentBridgeLease,
	candidate: PinnedToolRevision, evidence: SegmentEvidence,
) {
	const closure = evidence.closure;
	const store = runtime.runtimeStore;
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (!closure || store.database.isTransaction || (sync !== 2 && sync !== 3)) return deny();
	return store.transaction(() => {
		const { fields } = derive(runtime, snapshot, lease, candidate, readPinnedTaskContext(runtime, snapshot, lease.taskId));
		const payload = record.parse({
			...fields, kind: 'registered-segment-verification-input', schemaVersion: '1.0.0',
			evidenceDigest: sha256(evidence), processDigest: closure.processDigest,
		});
		const causalId = eventKey(lease);
		if (store.listEvents(snapshot.runId).some(event => event.causalId === causalId)) return deny();
		recordHostedSegment(runtime, snapshot, lease, evidence, payload.evidenceDigest);
		store.appendEvent(createEvent({ runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision,
			eventType: 'MODEL_OPERATION_COMPLETED', causalId, input: payload, payload, now: runtime.now() }));
		return payload;
	});
}

function readInput(runtime: Runtime, snapshot: Snapshot, operationId: string, readContext: typeof readPinnedTaskContext) {
	const { runtimeStore: store, rootDir } = runtime;
	const local = readTaskSegmentLease(rootDir, snapshot.runId);
	if (local?.status !== 'drained' || local.lease.operationId !== operationId) return deny();
	const { lease } = local;
	return store.transaction(() => {
		const basis = readContext(runtime, snapshot, lease.taskId);
		const candidate = readRetainedPinnedCandidate(runtime, basis, lease.attemptId);
		const events = store.listEvents(snapshot.runId).filter(event => event.causalId === eventKey(lease));
		const [event] = events;
		if (events.length !== 1 || event.eventType !== 'MODEL_OPERATION_COMPLETED' ||
			event.runtimeRevision !== snapshot.runtimeRevision || event.inputHash !== sha256(event.payload)) return deny();
		const payload = record.parse(event.payload);
		const { kind: _kind, schemaVersion: _version, evidenceDigest: _evidence, processDigest: _process, ...saved } = payload;
		const { fields, patch, retainedEdits } = derive(runtime, snapshot, lease, candidate, basis);
		if (sha256(fields) !== sha256(saved)) return deny();
		return { receipt: payload, patch, retainedEdits };
	});
}

export function readSegmentVerificationInput(runtime: Runtime, snapshot: Snapshot, operationId: string) {
	return readInput(runtime, snapshot, operationId, readPinnedTaskContext);
}

export function readSelectedSegmentVerificationInput(runtime: Runtime, snapshot: Snapshot, operationId: string) {
	return readInput(runtime, snapshot, operationId, readSelectedPinnedTaskContext);
}
