import path from 'node:path';
import { z } from 'zod';
import { afterSlicePass, sliceObligations, sliceRevisionsAlign } from './pinned-slice-membership.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import type { ClosureRecord, TaskRevision } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { canonicalizeAuthorVendor } from '../review/author-vendor.ts';
import { qaCheckpointAttemptKey, qaCheckpointReviewOperationId } from '../review/critic-budget.ts';
import { runQaCritic, type CriticGateResult } from '../review/critic-gate.ts';
import { buildCriticOperationId, computeScopeDigest } from '../review/critic-review.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { assertPinnedSnapshotFiles, writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { pinnedPreflightPlan } from './pinned-preflight-plan.ts';
import { pinnedQaDispatch, pinnedQaIntent, readGovernedQaProof } from './pinned-qa-governor.ts';
import { resolveCheckpointQualityContext } from './quality-context.ts';

const digest = z.string().regex(HASH_PATTERN);
const handoffSchema = z.strictObject({
	kind: z.literal('pinned-slice-qa'), bindingDigest: digest, checkpointId: z.string(), sliceId: z.string(),
	selectionHash: digest, closureHash: digest, sourceHash: digest, secretPathsHash: digest,
	authorVendor: z.literal('openai'), synthetic: z.boolean(),
});
const outcomeSchema = z.strictObject({
	kind: z.literal('pinned-slice-qa-outcome'), status: z.enum(['PASS', 'FAIL', 'UNAVAILABLE']),
	stateHash: digest, handoffHash: digest, reviewHash: digest.nullable(), synthetic: z.boolean(), governorProofHash: digest.optional(),
	qualityCheckpointBindingHash: digest, qualityCheckpointTreeSha: z.string(), attemptKey: z.string(),
});
const preflightHandoffSchema = z.strictObject({
	kind: z.literal('pinned-preflight-handoff'), qaOutcomeHash: digest, preflightPlanHash: digest,
});

function deny(reason = 'PINNED_QA_BINDING_UNAVAILABLE'): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned slice QA cannot proceed', { reason });
}

export function enterPinnedSliceQa(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>,
	closure: ClosureRecord, selected: TaskRevision,
) {
	const { binding, ref, plan } = readRegisteredImplementationBinding(runtime.runtimeStore, snapshot, runtime.now());
	const { checkpointId, ownerId } = closure.binding;
	const registration = runtime.runtimeStore.quality?.getWorktree(snapshot.runId, closure.registryId);
	if (snapshot.state !== 'EXECUTING_IMPLEMENTATION' || binding.transport !== 'cli-segment' ||
		!binding.criticProfiles.includes('critic-review') || closure.status !== 'reviewing' ||
		closure.binding.checkpointKind !== 'slice' || !ownerId || !registration) return deny();
	const secretPaths = loadHostProfile(runtime.rootDir).policy?.secretPaths ?? [];
	const payload = handoffSchema.parse({
		kind: 'pinned-slice-qa', bindingDigest: ref.digest, checkpointId, sliceId: ownerId,
		selectionHash: sha256(selected), closureHash: sha256(closure), sourceHash: registration.sourceHash,
		// Closed Codex segment admission already verified OpenAI identity and complete model coverage.
		authorVendor: 'openai', secretPathsHash: sha256(secretPaths),
		synthetic: !runtime.frozenRouteWorkspace?.codexCandidateQualification?.governedQa,
	});
	return runtime.transition(snapshot, {
		to: 'REVIEWING_QA', eventType: 'SLICE_CHECKPOINT_CREATED', causalId: `pinned-qa-${checkpointId}`,
		updates: {
			qualityPolicy: plan.qualityPolicy, qualityCheckpointId: checkpointId, qualityCheckpointKind: 'slice',
			qualityCheckpointSliceId: ownerId, qualityCheckpointTreeSha: closure.binding.treeSha,
			qualityCheckpointBindingHash: sha256(closure.binding),
		},
		payload,
	});
}

function readBasis(runtime: WorkflowRuntimeLike, store: RuntimeStore, snapshot: Readonly<RuntimeState>, signal: AbortSignal,
	preflight?: { qaStateHash: string },
) {
	signal.throwIfAborted();
	const { runId, runtimeRevision, qualityCheckpointId } = snapshot;
	const currentHash = sha256(snapshot);
	const stateHash = preflight?.qaStateHash ?? currentHash;
	const qaRevision = runtimeRevision - (preflight ? (snapshot.preflightBindingArtifact ? 2 : 1) : 0);
	if (snapshot.state !== (preflight ? 'VERIFYING_PREFLIGHT' : 'REVIEWING_QA') || !qualityCheckpointId ||
		sha256(store.getRun(runId)) !== currentHash ||
		snapshot.worktreePath || snapshot.integrationWorktreePath || store.getGitCommit(runId)) return deny();
	const handoffs = store.listEvents(runId).filter(event => event.causalId === `pinned-qa-${qualityCheckpointId}`);
	const [event] = handoffs;
	if (handoffs.length !== 1 || event.eventType !== 'SLICE_CHECKPOINT_CREATED' || event.runtimeRevision !== qaRevision ||
		event.stateHash !== stateHash || event.outputHash !== sha256(event.payload)) return deny();
	const handoff = handoffSchema.parse(event.payload);
	getSelectedApproval(runtime, snapshot);
	const { binding, ref, plan, capabilityDigest } = readRegisteredImplementationBinding(store, snapshot, runtime.now());
	const context = resolveCheckpointQualityContext(runtime, snapshot, { allowAccepted: true });
	const profile = loadHostProfile(runtime.rootDir);
	const capability = profile.implementationRoutes?.routes.find(route => route.routeId === binding.routeId);
	const secretPaths = profile.policy?.secretPaths ?? [];
	if (!context || context.correctionId || handoff.bindingDigest !== ref.digest || binding.transport !== 'cli-segment' ||
		!binding.criticProfiles.includes('critic-review') || !capability || sha256(capability) !== capabilityDigest ||
		sha256(secretPaths) !== handoff.secretPathsHash) return deny();
	const { closure, worktreeDir } = context;
	const { treeSha, candidateRevision, ownerId } = closure.binding;
	const bindingHash = sha256(closure.binding);
	const entry = closure.selectedRevisions.at(-1);
	const registration = store.quality.getWorktree(runId, closure.registryId);
	if (!ownerId || ownerId !== handoff.sliceId || handoff.checkpointId !== qualityCheckpointId ||
		closure.registryId !== qualityCheckpointId || sha256({ ...closure, status: 'reviewing' }) !== handoff.closureHash ||
		!entry || !registration ||
		registration.relativePath !== `worktrees/${qualityCheckpointId}` ||
		worktreeDir !== path.join(path.dirname(store.databasePath), registration.relativePath) ||
		registration.sourceHash !== handoff.sourceHash || closure.binding.baseCommitSha !== binding.baseCommitSha ||
		closure.binding.revisionSetHash !== sha256(closure.selectedRevisions)) return deny();
	const selected = store.quality.getCurrentTaskRevision(runId, entry.taskId);
	if (!selected || sha256(selected) !== handoff.selectionHash || selected.executionRevision !== candidateRevision ||
		entry.executionRevision !== candidateRevision || selected.patchHash !== entry.patchHash || selected.targetTreeSha !== treeSha ||
		!sliceRevisionsAlign(plan, ownerId, closure.selectedRevisions,
			taskId => store.quality.getCurrentTaskRevision(runId, taskId), treeSha)) return deny();
	const files = writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, treeSha, null, secretPaths, signal);
	if (sha256({ treeSha, files }) !== handoff.sourceHash ||
		closure.binding.preparationHash !== sha256({ sourceHash: handoff.sourceHash, selectedHash: handoff.selectionHash })) return deny();
	assertPinnedSnapshotFiles(worktreeDir, files, signal);
	const obligations = sliceObligations(plan, ownerId, plan.evidenceObligations);
	const discharged = obligations.length ? closure.receiptHashes.flatMap(hash => {
		const receipt = store.quality.getReceiptByHash(runId, hash);
		if (receipt?.status !== 'passed' || receipt.bindingHash !== bindingHash) return deny();
		return receipt.dischargedObligationIds;
	}) : [];
	if (sha256(discharged.sort()) !== sha256(obligations.map(item => item.obligationId).sort()) ||
		(!obligations.length && (closure.receiptHashes.length !== 1 || closure.receiptHashes.some(hash =>
			!selected.receiptHashes.includes(hash) || !store.quality.getVerificationReceipt(runId, hash))))) return deny();
	return { context, handoff, handoffHash: sha256(handoff), bindingHash, stateHash, qaRevision, deadlineAtMs: binding.deadlineAtMs };
}

function qaEvidence(runtime: WorkflowRuntimeLike, store: RuntimeStore, snapshot: Readonly<RuntimeState>, signal: AbortSignal,
	preflight?: { qaStateHash: string },
) {
	const { runId } = snapshot;
	const read = () => readBasis(runtime, store, snapshot, signal, preflight);
	const { context, handoff, handoffHash, bindingHash, stateHash, qaRevision, deadlineAtMs } = read();
	const governed = runtime.frozenRouteWorkspace?.codexCandidateQualification?.governedQa;
	if (handoff.synthetic === Boolean(governed)) return deny();
	const { checkpointId } = handoff;
	const { candidateRevision, approvedSpecHash, taskPlanHash, treeSha, ownerId } = context.closure.binding;
	const attemptKey = qaCheckpointAttemptKey({ approvedSpecHash, taskPlanHash, treeSha, sliceId: ownerId, checkpointKind: 'slice' });
	const artifactHash = sha256({ attemptKey, bindingHash, qualityPolicyHash: sha256(context.policy), receiptHashes: context.closure.receiptHashes });
	const reservationId = qaCheckpointReviewOperationId({ runId, checkpointId, candidateRevision, attemptKey });
	const requestKey = `pinned-qa-dispatch-${checkpointId}`;
	const outcomeKey = `pinned-qa-outcome-${checkpointId}`;
	const exactEvent = (causalId: string, type: 'MODEL_OPERATION_REQUESTED' | 'REVIEW_EVALUATED') => {
		const events = store.listEvents(runId).filter(event => event.causalId === causalId);
		if (!events.length) return null;
		const [event] = events;
		if (events.length !== 1 || event.eventType !== type || event.runtimeRevision !== qaRevision ||
			event.inputHash !== sha256(event.payload)) return deny();
		return event.payload;
	};
	const intent = () => {
		const payload = exactEvent(requestKey, 'MODEL_OPERATION_REQUESTED');
		if (!payload) return null;
		const saved = pinnedQaIntent.parse(payload);
		if (saved.handoffHash !== handoffHash || saved.stateHash !== stateHash ||
			store.quality.getQaDispatchIntent(runId, reservationId)?.governorOperationId !== saved.operationId) return deny();
		return saved;
	};
	const governorProof = () => {
		const saved = intent();
		return saved && governed ? readGovernedQaProof(governed, {
			runId, bindingDigest: handoff.bindingDigest, authorVendor: handoff.authorVendor, intent: saved,
		}) : null;
	};
	const reviewed = () => {
		const saved = intent();
		if (!saved) return null;
		const matches = store.listCriticReviews(runId).filter(review => review.phase === 'qa' && review.attemptKey === attemptKey);
		if (!matches.length) return null;
		const [review] = matches;
		const operationId = buildCriticOperationId({ runId, phase: 'qa', generation: review.generation, scopeDigest: computeScopeDigest(attemptKey) });
		if (matches.length !== 1 || operationId !== saved.operationId || review.artifactHash !== artifactHash ||
			canonicalizeAuthorVendor(review.reviewerVendor) !== review.reviewerVendor ||
			review.reviewerVendor === handoff.authorVendor || !store.quality.getBudget(runId)?.reservations.some(item =>
				item.operationId === reservationId && item.status === 'consumed')) return deny();
		const proof = governorProof();
		if (proof && (proof.route.canonicalVendor !== review.reviewerVendor || proof.route.model !== review.reviewerModel)) return deny();
		return review;
	};
	const getOutcome = () => {
		const priorOutcome = exactEvent(outcomeKey, 'REVIEW_EVALUATED');
		if (!priorOutcome) return null;
		const outcome = outcomeSchema.parse(priorOutcome);
		const review = reviewed();
		if (outcome.stateHash !== stateHash || outcome.handoffHash !== handoffHash || outcome.attemptKey !== attemptKey ||
			outcome.qualityCheckpointBindingHash !== bindingHash || outcome.qualityCheckpointTreeSha !== treeSha ||
			outcome.synthetic !== handoff.synthetic ||
			outcome.governorProofHash !== (review && governed ? sha256(governorProof()) : undefined) ||
			outcome.reviewHash !== (review ? sha256(review) : null) ||
			(outcome.status === 'PASS') !== (context.closure.status === 'accepted') ||
			(outcome.status === 'PASS' && (!review || review.hasP1))) return deny();
		return outcome;
	};
	return {
		read, context, handoff, handoffHash, bindingHash, stateHash, attemptKey, artifactHash,
		reservationId, requestKey, outcomeKey, intent, reviewed, getOutcome, treeSha, governorProof, deadlineAtMs,
	};
}

export function readPinnedQaForPreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, signal: AbortSignal) {
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || snapshot.state !== 'VERIFYING_PREFLIGHT' || !snapshot.qualityCheckpointId) return deny();
	const events = store.listEvents(snapshot.runId);
	const matches = events.filter(event => event.causalId === `pinned-preflight-${snapshot.qualityCheckpointId}`);
	const [event] = matches;
	const artifact = snapshot.preflightBindingArtifact;
	const canonical = artifact ? events.filter(item => item.eventType === 'VERIFICATION_PASSED' &&
		item.payload.kind === 'pinned-canonical-preflight' && item.payload.artifact === artifact) : [];
	const [bound] = canonical;
	if (matches.length !== 1 || event.eventType !== 'VERIFICATION_PREPARED' || !event.inputHash ||
		event.outputHash !== sha256(event.payload) || event.runtimeRevision !== snapshot.runtimeRevision - (artifact ? 1 : 0) ||
		(artifact ? canonical.length !== 1 || bound.runtimeRevision !== snapshot.runtimeRevision ||
			bound.stateHash !== sha256(snapshot) || bound.outputHash !== sha256(bound.payload) ||
			bound.payload.status !== 'OK' || bound.payload.targetTreeSha !== snapshot.targetTreeSha || event.stateHash !== bound.inputHash
			: event.stateHash !== sha256(snapshot))) return deny();
	const link = preflightHandoffSchema.parse(event.payload);
	const { context, getOutcome } = qaEvidence(runtime, store, snapshot, signal, { qaStateHash: event.inputHash });
	const outcome = getOutcome();
	if (!outcome || outcome.status !== 'PASS' || sha256(outcome) !== link.qaOutcomeHash ||
		snapshot.targetTreeSha !== context.closure.binding.treeSha) return deny();
	return { context, link, synthetic: outcome.synthetic, governorProofHash: outcome.governorProofHash };
}

export async function executePinnedSliceQa(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const governor = port?.qaGovernor;
	const governed = port?.governedQa;
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || !port || (governed
		? governor || typeof governed.execute !== 'function' || typeof governed.readLedger !== 'function'
		: governor?.synthetic !== true || typeof governor.execute !== 'function')) {
		return deny('PINNED_QA_QUALIFICATION_GOVERNOR_REQUIRED');
	}
	const durable = () => {
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return deny('PINNED_QA_DURABLE_STORE_REQUIRED');
	};
	durable();
	const { runId, runtimeRevision } = snapshot;
	const { read, context, handoff, handoffHash, bindingHash, stateHash, attemptKey, artifactHash,
		reservationId, requestKey, outcomeKey, intent, reviewed, getOutcome, treeSha, governorProof, deadlineAtMs } =
		qaEvidence(runtime, store, snapshot, port.signal);
	const finish = (outcome: z.infer<typeof outcomeSchema>) => {
		if (outcome.status !== 'PASS' || typeof port.preflightRunner !== 'function' ||
			outcome.synthetic === Boolean(port.governedQa)) return { snapshot };
		const livePlan = store.getTaskPlan(runId);
		if (livePlan && afterSlicePass(livePlan.tasks) === 'continue') {
			return { snapshot: runtime.transition(snapshot, {
				to: 'EXECUTING_IMPLEMENTATION', eventType: 'REVIEW_EVALUATED',
				causalId: `pinned-slice-continue-${handoff.checkpointId}`, updates: {}, payload: outcome,
			}) };
		}
		const { context: accepted } = read();
		const plan = pinnedPreflightPlan(runtime, snapshot, accepted);
		const payload = preflightHandoffSchema.parse({
			kind: 'pinned-preflight-handoff', qaOutcomeHash: sha256(outcome), preflightPlanHash: sha256(plan),
		});
		const modelOperations = store.database
			.prepare('SELECT operation_id FROM model_operations WHERE run_id = ? ORDER BY operation_id')
			.all(runId)
			.map(row => String(row.operation_id ?? ''));
		return { snapshot: runtime.transition(snapshot, {
			to: 'VERIFYING_PREFLIGHT', eventType: 'VERIFICATION_PREPARED', causalId: `pinned-preflight-${handoff.checkpointId}`,
			updates: { targetTreeSha: treeSha, modelOperations }, payload,
		}) };
	};
	const priorOutcome = getOutcome();
	if (priorOutcome) return finish(priorOutcome);
	if (context.closure.status !== 'reviewing') return deny();
	const guarded = pinnedQaDispatch({ store, runId, runtimeRevision, handoffHash, stateHash,
		bindingDigest: handoff.bindingDigest, authorVendor: handoff.authorVendor, requestKey,
		reservationId, intent, read, durable, now: runtime.now, deadlineAtMs, signal: port.signal, synthetic: governor, governed });
	let result: Readonly<CriticGateResult> | undefined;
	// Once the dispatch is exposed, only an exact already-accounted result can resume this qualification.
	if (reviewed() || (!intent() && !store.quality.getBudget(runId)?.reservations.some(item => item.operationId === reservationId))) {
		try {
			result = await runQaCritic({
				runtime: { runtimeStore: store, artifactStore: runtime.artifactStore, registry: runtime.registry, governor: guarded },
				snapshot, checkpointContext: { ...context, singleDispatchQualification: { authorVendors: [handoff.authorVendor] } },
			});
		} catch (error) {
			if (!(error instanceof SdlcError)) throw error;
			const reason = error.metadata?.reason;
			const operationId = store.quality.getQaDispatchIntent(runId, reservationId)?.governorOperationId ?? reservationId;
			store.recordDiagnostic({ runId, taskId: handoff.sliceId, kind: 'pinned-slice-qa-critic-unavailable', causalId: `${outcomeKey}-cause`,
				payload: { code: error.code, cause: error.message.slice(0, 400), operationId, ...(typeof reason === 'string' ? { reason } : {}),
					...(typeof error.metadata?.dispatchFailure === 'string' ? { dispatchFailure: error.metadata.dispatchFailure } : {}) } });
		}
	}
	await runtime.onBoundary('pinned-slice-critic-returned', { runId, runtimeRevision });
	durable();
	const finished = store.transaction(() => {
		read();
		if (getOutcome()) return deny();
		const proof = reviewed();
		const pass = proof && !proof.hasP1 && (result?.status === 'PASS' || result?.status === 'SKIP') &&
			result.artifactHash === artifactHash && result.attemptKey === attemptKey && result.review?.reviewId === proof.reviewId;
		const status = pass ? 'PASS' : proof?.hasP1 ? 'FAIL' : 'UNAVAILABLE';
		const payload = outcomeSchema.parse({
			kind: 'pinned-slice-qa-outcome', status, stateHash, handoffHash, reviewHash: proof ? sha256(proof) : null,
			qualityCheckpointBindingHash: bindingHash, qualityCheckpointTreeSha: treeSha, attemptKey, synthetic: handoff.synthetic,
			...(proof && governed ? { governorProofHash: sha256(governorProof()) } : {}),
		});
		if (pass) store.quality.setClosureStatus(runId, handoff.checkpointId, context.closure.binding.candidateRevision, 'accepted');
		store.appendEvent(createEvent({ eventType: 'REVIEW_EVALUATED', runId, runtimeRevision,
			causalId: outcomeKey, input: payload, payload, now: runtime.now() }));
		try {
			return finish(payload);
		} catch (error) {
			if (error instanceof SdlcError && error.metadata?.reason === 'PINNED_PREFLIGHT_PLAN_UNAVAILABLE') return { error };
			throw error;
		}
	});
	if ('error' in finished) throw finished.error;
	return finished;
}
