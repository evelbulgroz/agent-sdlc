import { z } from 'zod';
import {
	taskSegmentLeaseDigest, type createImplementationGovernor, type ImplementationGovernorOptions,
	type TaskSegmentRequest,
} from '@evelbulgroz/model-usage-govenor';
import { implementationCompletionActionSchema } from '../execution/implementation-completion.ts';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import { openPinnedCandidatePublication } from './pinned-candidate-publication.ts';
import { buildPinnedTaskBrief } from './pinned-task-brief.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import type { PinnedCheckRunner } from './pinned-named-check.ts';
import { prepareTaskSegmentBridge } from './task-segment-bridge.ts';
import { taskSegmentRevisionDigest } from './task-segment-candidate-port.ts';
import { recordSegmentVerificationInput } from './task-segment-verification-input.ts';

type ImplementationGovernor = ReturnType<typeof createImplementationGovernor>;
type Governor = Pick<ImplementationGovernor, 'executeTaskSegment' | 'inspectImplementationOperation'> &
	Partial<Pick<ImplementationGovernor, 'recoverImplementationOperation'>>;
type ClosedEvidence = Omit<Extract<Awaited<ReturnType<Governor['executeTaskSegment']>>, { transport: 'cli-segment' }>, 'proposal'>;
type Bridge = Awaited<ReturnType<typeof prepareTaskSegmentBridge>>;
type Runtime = Parameters<typeof prepareTaskSegmentBridge>[0];
type Snapshot = Parameters<typeof prepareTaskSegmentBridge>[1];
type GovernorFactory = (ports: {
	bridge: Bridge['provider']; authorizeTask: ImplementationGovernorOptions['authorizeTask'];
	authorizeRecovery: ImplementationGovernorOptions['authorizeRecovery'];
}) => Governor;
const completion = z.strictObject({ kind: z.literal('complete'), summary: z.string().trim().min(1).max(8192) });

const clip = (value: unknown) => typeof value === 'string' ? value.slice(0, 200) : null;

export function segmentOutcomeMetadata(outcome: unknown) {
	const { status, reason, terminal } = (outcome && typeof outcome === 'object' ? outcome : {}) as
		{ status?: unknown; reason?: unknown; terminal?: unknown };
	return { segmentStatus: clip(status), segmentReason: clip(reason), segmentTerminal: typeof terminal === 'boolean' ? terminal : null };
}

function stop(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Governed task segment has no current, closed completion');
}

export async function executePinnedTaskSegment(
	runtime: Runtime, snapshot: Snapshot,
	{ taskId, attemptId, operationId, checkRunner, createGovernor, signal }: {
		taskId: string; attemptId: string; operationId: string;
		checkRunner: PinnedCheckRunner; createGovernor: GovernorFactory; signal: AbortSignal;
	},
): Promise<{
	action: z.infer<typeof completion>;
	candidate: ReturnType<ReturnType<typeof openPinnedCandidatePublication>['readRevision']>;
	evidence: ClosedEvidence;
}> {
	signal.throwIfAborted();
	const { runtimeStore: store, rootDir } = runtime;
	const { runId } = snapshot;
	const causalId = `registered-segment:${operationId}`;
	const registration = () => readRegisteredImplementationBinding(store, store.getRun(runId), runtime.now());
	const exactClaim = () => {
		const claim = readLatestTaskImplementationAttempt(store, runId, taskId);
		if (!claim || claim.input.attemptId !== attemptId || claim.input.runtimeRevision !== snapshot.runtimeRevision) return stop();
		return claim;
	};
	const claim = exactClaim();
	const saved = registration();
	if (saved.binding.transport !== 'cli-segment' || store.listEvents(runId).some(event => event.causalId === causalId)) return stop();
	const buildBrief = () => buildPinnedTaskBrief(runtime, snapshot, { taskId, candidateTree: claim.input.inputTree });
	const scopeDigest = () => {
		const { task, secretPaths, parentSelectionDigest } = readPinnedTaskContext(runtime, snapshot, taskId);
		return sha256({ task, secretPaths, parentSelectionDigest });
	};
	const brief = buildBrief();
	const scope = scopeDigest();
	const bridge = await prepareTaskSegmentBridge(runtime, snapshot, { taskId, attemptId, operationId }, { checkRunner });
	try {
		const request: TaskSegmentRequest = {
			schemaVersion: '1.0.0', implementationBindingRef: saved.ref, lease: bridge.lease,
			phase: claim.debited ? 'repair' : 'implementation', deadlineAtMs: saved.binding.deadlineAtMs,
			prompt: `Use the approved task brief below. List approved paths, read exact blobs, and publish edits using the scoped tools. ` +
				`Use the latest candidate revision for each tool call. Run assigned checks by check ID. Return only the completion summary.\n` +
				`Initial candidate revision: ${JSON.stringify({ sequence: 0, treeSha: claim.input.inputTree })}\n${brief.content}`,
			structuredOutputSchema: implementationCompletionActionSchema(),
		};
		const payload = {
			kind: 'registered-task-segment', requestHash: sha256(request), leaseDigest: taskSegmentLeaseDigest(bridge.lease),
			bindingDigest: saved.ref.digest, stateHash: sha256(snapshot), briefDigest: brief.digest, scopeDigest: scope,
		};
		const assertBasis = () => {
			signal.throwIfAborted();
			if (registration().ref.digest !== payload.bindingDigest || sha256(exactClaim()) !== sha256(claim) ||
				scopeDigest() !== payload.scopeDigest || buildBrief().digest !== payload.briefDigest) stop();
		};
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) stop();
		store.transaction(() => {
			assertBasis();
			if (store.listEvents(runId).some(event => event.causalId === causalId)) stop();
			store.appendEvent(createEvent({
				runId, runtimeRevision: snapshot.runtimeRevision, eventType: 'MODEL_OPERATION_REQUESTED',
				causalId, input: payload, payload, now: runtime.now(),
			}));
		});
		let entered = false;
		let authorityUsed = false;
		let readingOutcome = false;
		const intentMatches = () => {
			const events = store.listEvents(runId).filter(event => event.causalId === causalId);
			const [event] = events;
			return events.length === 1 && event.eventType === 'MODEL_OPERATION_REQUESTED' &&
				event.runtimeRevision === snapshot.runtimeRevision && event.inputHash === sha256(payload) &&
				sha256(event.payload) === event.inputHash;
		};
		const governor = createGovernor({
			bridge: {
				connect(lease, maxCalls, launchSignal) {
					return Promise.resolve().then(() => {
						if (!entered || !authorityUsed) return stop();
						assertBasis();
						if (!intentMatches()) return stop();
						return bridge.provider.connect(lease, maxCalls, launchSignal);
					});
				},
				async revokeAndDrain(lease, closeSignal) {
					if (!entered || !authorityUsed) return stop();
					return bridge.provider.revokeAndDrain(lease, closeSignal);
				},
			},
			authorizeTask(binding, candidate) {
				try {
					if (!entered || authorityUsed || sha256(binding) !== payload.bindingDigest ||
						sha256(candidate) !== payload.requestHash) return false;
					return store.transaction(() => {
						assertBasis();
						const local = readTaskSegmentLease(rootDir, runId);
						authorityUsed = intentMatches() && local?.status === 'open' &&
							taskSegmentLeaseDigest(local.lease) === payload.leaseDigest;
						return authorityUsed;
					});
				} catch { return false; }
			},
			authorizeRecovery(ref, id) {
				try {
					return readingOutcome && id === operationId && sha256(ref) === sha256(saved.ref) && intentMatches();
				} catch { return false; }
			},
		});
		const outcome = await (async () => {
			entered = true;
			try { return await governor.executeTaskSegment(request, signal); }
			finally { entered = false; }
		})();
		if (outcome.status !== 'completed') {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Governed task segment has no current, closed completion',
				{ reason: 'PINNED_SEGMENT_NOT_COMPLETED', ...segmentOutcomeMetadata(outcome) });
		}
		if (!authorityUsed || !('proposal' in outcome)) return stop();
		let recorded;
		readingOutcome = true;
		try { recorded = await governor.inspectImplementationOperation(saved.ref, operationId); }
		finally { readingOutcome = false; }
		const { proposal, ...returnedEvidence } = outcome;
		if (!recorded || sha256(recorded) !== sha256(returnedEvidence) ||
			outcome.transport !== 'cli-segment' || outcome.runId !== runId || outcome.taskId !== taskId ||
			outcome.operationId !== operationId || outcome.attemptId !== attemptId ||
			outcome.candidateRevision !== bridge.lease.initialRevision || outcome.reason !== 'completed' ||
			outcome.requestedRouteId !== saved.binding.routeId || outcome.actualRouteId !== saved.binding.routeId ||
			outcome.identity?.canonicalVendor !== 'openai' || outcome.identity.modelCoverage !== 'complete' || !outcome.identity.model ||
			outcome.usage.kind !== 'complete' || outcome.usage.estimateMicrousd > outcome.reservationMicrousd ||
			outcome.financialHoldMicrousd !== 0 || !outcome.quiescent || !outcome.closure || outcome.startedAtMs === null ||
			!HASH_PATTERN.test(outcome.closure.processDigest)) return stop();
		const local = readTaskSegmentLease(rootDir, runId);
		if (local?.status !== 'drained' || taskSegmentLeaseDigest(local.lease) !== payload.leaseDigest ||
			sha256(local.acknowledgement) !== sha256(outcome.closure.bridge)) return stop();
		const candidate = openPinnedCandidatePublication(runtime, snapshot, taskId, attemptId, { requireExisting: true }).readRevision();
		if (taskSegmentRevisionDigest(bridge.lease, candidate) !== local.acknowledgement.finalRevision ||
			candidate.sequence + 1 !== local.acknowledgement.fenceSequence) return stop();
		assertBasis();
		const action = completion.parse(proposal);
		assertAuthoritativeInputSafe(action, 'Segment completion');
		recordSegmentVerificationInput(runtime, snapshot, bridge.lease, candidate, returnedEvidence);
		return { action, candidate, evidence: returnedEvidence };
	} finally { await bridge.close(); }
}
