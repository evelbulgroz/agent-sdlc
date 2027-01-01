import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { loadHostProfile } from '../host/host-profile.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { canonicalizeAuthorVendor } from '../review/author-vendor.ts';
import { qaCheckpointAttemptKey, qaCheckpointReviewOperationId } from '../review/critic-budget.ts';
import { buildCriticOperationId, computeScopeDigest, CriticReviewAdapter } from '../review/critic-review.ts';
import { governedQaDispatch, qaDispatchIntent, qaDispatchLimits } from '../review/qa-resources.ts';
import { assertPinnedSnapshotFiles, writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { pinnedQaDispatch, pinnedQaIntent, readGovernedQaProof } from './pinned-qa-governor.ts';
import { readPinnedQaForPreflight } from './pinned-slice-qa.ts';

const digest = z.string().regex(HASH_PATTERN);
const tree = z.string().regex(/^[a-f0-9]{40}$/u);
const handoffSchema = z.strictObject({
	kind: z.literal('pinned-final-review-handoff'), artifact: digest, targetTreeSha: tree,
	qaOutcomeHash: digest, checkpointId: z.string().min(1), synthetic: z.boolean(),
	governorProofHash: digest.optional(),
});
const outcomeSchema = z.strictObject({
	kind: z.literal('pinned-final-review-outcome'), status: z.enum(['PASS', 'FAIL', 'UNAVAILABLE']),
	stateHash: digest, handoffHash: digest, reviewHash: digest.nullable(), artifact: digest, targetTreeSha: tree,
	synthetic: z.boolean(), governorProofHash: digest.optional(),
});

function deny(reason = 'PINNED_FINAL_REVIEW_UNAVAILABLE'): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned final review cannot proceed', { reason });
}

export function handoffPinnedFinalReview(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const checkpointId = snapshot.qualityCheckpointId;
	if (!port?.signal || !checkpointId || !snapshot.preflightBindingArtifact || snapshot.state !== 'VERIFYING_PREFLIGHT') {
		return deny();
	}
	const proved = readPinnedQaForPreflight(runtime, snapshot, port.signal);
	if (proved.context.closure.binding.treeSha !== snapshot.targetTreeSha ||
		proved.context.closure.registryId !== checkpointId) return deny();
	const payload = handoffSchema.parse({
		kind: 'pinned-final-review-handoff', artifact: snapshot.preflightBindingArtifact,
		targetTreeSha: snapshot.targetTreeSha, qaOutcomeHash: proved.link.qaOutcomeHash, checkpointId,
		synthetic: proved.synthetic, ...(proved.governorProofHash ? { governorProofHash: proved.governorProofHash } : {}),
	});
	return { snapshot: runtime.transition(snapshot, {
		to: 'REVIEWING_QA', eventType: 'VERIFICATION_PREPARED', causalId: `pinned-final-review-${checkpointId}`,
		updates: {}, payload,
	}) };
}

function excerpt(root: string, relative: string): string {
	if (!relative || relative.includes('..') || path.isAbsolute(relative)) return '';
	const full = path.join(root, relative);
	if (!full.startsWith(root + path.sep)) return '';
	try { return fs.readFileSync(full, 'utf8').slice(0, 4000); } catch { return ''; }
}

export async function executePinnedFinalReview(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const governor = port?.qaGovernor;
	const governed = port?.governedQa;
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || !port?.signal || (governed
		? governor || typeof governed.execute !== 'function' || typeof governed.readLedger !== 'function'
		: governor?.synthetic !== true || typeof governor.execute !== 'function')) {
		return deny('PINNED_FINAL_REVIEW_GOVERNOR_REQUIRED');
	}
	const { runId, runtimeRevision, qualityCheckpointId } = snapshot;
	const stateHash = sha256(snapshot);
	const events = () => store.listEvents(runId);
	const handoffEvent = () => {
		const matches = events().filter(event => event.causalId === `pinned-final-review-${qualityCheckpointId}`);
		const [event] = matches;
		if (matches.length !== 1 || event.eventType !== 'VERIFICATION_PREPARED' || event.runtimeRevision !== runtimeRevision ||
			event.stateHash !== stateHash || event.outputHash !== sha256(event.payload)) return deny();
		return event;
	};
	const savedHandoff = handoffSchema.parse(handoffEvent().payload);
	if (savedHandoff.artifact !== snapshot.preflightBindingArtifact || savedHandoff.targetTreeSha !== snapshot.targetTreeSha ||
		savedHandoff.synthetic === Boolean(governed) || snapshot.state !== 'REVIEWING_QA' ||
		snapshot.worktreePath || snapshot.integrationWorktreePath || store.getGitCommit(runId)) return deny();
	const prepare = () => {
		port.signal.throwIfAborted();
		if (sha256(store.getRun(runId)) !== stateHash) return deny('PINNED_RUNTIME_CHANGED');
		const handoff = handoffSchema.parse(handoffEvent().payload);
		getSelectedApproval(runtime, snapshot);
		const binding = runtime.artifactStore.readJson(handoff.artifact);
		const { binding: registered, ref, plan } = readRegisteredImplementationBinding(store, snapshot, runtime.now());
		const [slice] = events().filter(event => event.causalId === `pinned-qa-${handoff.checkpointId}`);
		const [outcome] = events().filter(event => event.causalId === `pinned-qa-outcome-${handoff.checkpointId}`);
		const secretPaths = loadHostProfile(runtime.rootDir).policy?.secretPaths ?? [];
		const [closure] = store.quality.listClosures(runId).filter(item => item.registryId === handoff.checkpointId);
		const registration = closure ? store.quality.getWorktree(runId, closure.registryId) : null;
		const packets = store.quality.listSlicePackets(runId).filter(item => item.checkpointId === handoff.checkpointId);
		if (binding?.status !== 'OK' || binding.canonical !== true || binding.targetTreeSha !== handoff.targetTreeSha ||
			registered.transport !== 'cli-segment' || !registered.criticProfiles.includes('critic-review') ||
			!slice || sha256(secretPaths) !== slice.payload.secretPathsHash || slice.payload.authorVendor !== 'openai' ||
			slice.payload.bindingDigest !== ref.digest || !outcome || sha256(outcome.payload) !== handoff.qaOutcomeHash ||
			outcome.payload.status !== 'PASS' || !closure || closure.status !== 'accepted' || !registration ||
			packets.length !== 1 || packets[0].compactedText.length === 0) return deny();
		const worktreeDir = path.join(path.dirname(store.databasePath), registration.relativePath);
		const files = writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, handoff.targetTreeSha, null, secretPaths, port.signal);
		assertPinnedSnapshotFiles(worktreeDir, files, port.signal);
		return { handoff, plan, bindingDigest: ref.digest, authorVendor: 'openai' as const, closure, packets, worktreeDir,
			deadlineAtMs: registered.deadlineAtMs };
	};
	const basis = prepare();
	const { handoff, closure, packets, worktreeDir } = basis;
	const attemptKey = qaCheckpointAttemptKey({
		approvedSpecHash: closure.binding.approvedSpecHash, taskPlanHash: closure.binding.taskPlanHash,
		checkpointKind: 'final', sliceId: null, treeSha: handoff.targetTreeSha,
	});
	const artifactHash = sha256({
		attemptKey, artifact: handoff.artifact, targetTreeSha: handoff.targetTreeSha, qaOutcomeHash: handoff.qaOutcomeHash,
	});
	const reservationId = qaCheckpointReviewOperationId({
		runId, checkpointId: handoff.checkpointId, candidateRevision: closure.binding.candidateRevision, attemptKey,
	});
	const requestKey = `pinned-final-review-dispatch-${handoff.checkpointId}`;
	const outcomeKey = `pinned-final-review-outcome-${handoff.checkpointId}`;
	const handoffHash = sha256(handoff);
	const exact = (causalId: string, type: 'MODEL_OPERATION_REQUESTED' | 'REVIEW_EVALUATED') => {
		const matches = events().filter(event => event.causalId === causalId);
		if (!matches.length) return null;
		const [event] = matches;
		if (matches.length !== 1 || event.eventType !== type || event.runtimeRevision !== runtimeRevision ||
			event.inputHash !== sha256(event.payload)) return deny();
		return event.payload;
	};
	const intent = () => {
		const payload = exact(requestKey, 'MODEL_OPERATION_REQUESTED');
		if (!payload) return null;
		const saved = pinnedQaIntent.parse(payload);
		if (saved.kind !== 'pinned-final-review-dispatch' || saved.handoffHash !== handoffHash || saved.stateHash !== stateHash ||
			store.quality.getQaDispatchIntent(runId, reservationId)?.governorOperationId !== saved.operationId) return deny();
		return saved;
	};
	const review = () => {
		const saved = intent();
		if (!saved) return null;
		const matches = store.listCriticReviews(runId).filter(item => item.phase === 'qa' && item.attemptKey === attemptKey);
		if (!matches.length) return null;
		const [item] = matches;
		const operationId = buildCriticOperationId({
			runId, phase: 'qa', generation: item.generation, scopeDigest: computeScopeDigest(attemptKey),
		});
		if (matches.length !== 1 || operationId !== saved.operationId || item.artifactHash !== artifactHash ||
			canonicalizeAuthorVendor(item.reviewerVendor) !== item.reviewerVendor || item.reviewerVendor === 'openai' ||
			!store.quality.getBudget(runId)?.reservations.some(entry => entry.operationId === reservationId && entry.status === 'consumed')) {
			return deny();
		}
		return item;
	};
	const approve = (current: NonNullable<ReturnType<typeof review>>) => runtime.transition(snapshot, {
		to: 'READY_FOR_GIT_APPROVAL', eventType: 'RUN_READY_FOR_GIT_APPROVAL',
		causalId: `pinned-final-ready-${handoff.checkpointId}`,
		updates: { pendingInterruptId: null, blockedReason: null, lastError: null },
		payload: { kind: 'pinned-final-review-ready', artifact: handoff.artifact, targetTreeSha: handoff.targetTreeSha,
			reviewHash: sha256(current) },
	});
	const prior = exact(outcomeKey, 'REVIEW_EVALUATED');
	if (prior) {
		const parsed = outcomeSchema.parse(prior);
		if (parsed.status !== 'PASS') return { snapshot };
		const current = review();
		if (!current || current.hasP1) return deny();
		return { snapshot: approve(current) };
	}
	const durable = () => {
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return deny('PINNED_FINAL_REVIEW_DURABLE_STORE_REQUIRED');
	};
	durable();
	const gate = { runtimeStore: store, registry: runtime.registry, artifactStore: runtime.artifactStore };
	const limits = qaDispatchLimits(gate, runId, basis.plan.qualityPolicy, reservationId);
	if (!limits) return deny('PINNED_FINAL_REVIEW_BUDGET_UNAVAILABLE');
	const guarded = pinnedQaDispatch({
		store, runId, runtimeRevision, handoffHash, stateHash, bindingDigest: basis.bindingDigest,
		authorVendor: basis.authorVendor, requestKey, reservationId, deadlineAtMs: basis.deadlineAtMs, signal: port.signal,
		intent, read: prepare, durable, now: runtime.now, synthetic: governor, governed, kind: 'pinned-final-review-dispatch',
	});
	const loaded = runtime.registry.loadRole('critic-reviewer');
	const adapter = new CriticReviewAdapter({
		rootDir: runtime.registry.rootDir, runtimeStore: store,
		governor: governedQaDispatch({ ...gate, governor: guarded }, runId, reservationId, limits, basis.plan.qualityPolicy),
	});
	// Match the id executeReview will request after any earlier QA review on this run.
	const generation = adapter.resolveEffectiveGeneration({
		runId, phase: 'qa', scopeDigest: computeScopeDigest(attemptKey), generation: snapshot.activeGeneration ?? 0,
	});
	if (!intent()) store.quality.reserveBudget(runId, {
		operationId: reservationId, kind: 'review', checkpointId: handoff.checkpointId,
		candidateRevision: closure.binding.candidateRevision, status: 'reserved',
	}, qaDispatchIntent(runId, attemptKey, generation, limits));
	let result: Awaited<ReturnType<CriticReviewAdapter['executeReview']>> | undefined;
	if (!review()) {
		const excerpts = packets[0].sourcePaths.map(file => excerpt(worktreeDir, file)).filter(Boolean);
		const acceptanceCriteria = [...new Set(basis.plan.evidenceObligations.map(item => item.criterionId))].sort();
		result = await adapter.executeReview({
			runId, generation, generationIsFinal: true, phase: 'qa', scope: attemptKey, authorVendors: [basis.authorVendor],
			promptPolicy: loaded.promptPolicy, specSummary: [
				`Final review for canonical preflight ${handoff.artifact}.`, `Tree ${handoff.targetTreeSha}.`,
				...packets[0].sourcePaths,
			].join('\n'),
			acceptanceCriteria,
			testOutput: [packets[0].compactedText, ...excerpts].join('\n'),
			touchedFiles: [], requireUntruncatedInput: true, requireAffirmativeVerdict: true,
			artifactHash, attemptKey, groundingRootDir: worktreeDir, requestedLimits: limits,
		});
	}
	await runtime.onBoundary('pinned-final-critic-returned', { runId, runtimeRevision });
	durable();
	return store.transaction(() => {
		prepare();
		if (exact(outcomeKey, 'REVIEW_EVALUATED')) return deny();
		const saved = review();
		const recorded = intent();
		const proof = saved && governed && recorded ? readGovernedQaProof(governed, {
			runId, bindingDigest: basis.bindingDigest, authorVendor: basis.authorVendor, intent: recorded,
		}) : null;
		if (governed && (!proof || proof.route.canonicalVendor !== saved?.reviewerVendor || proof.route.model !== saved.reviewerModel)) {
			return deny();
		}
		const matched = !result || (result.status === 'PASS' && !result.hasP1 && result.artifactHash === artifactHash &&
			result.attemptKey === attemptKey && result.reviewId === saved?.reviewId);
		const pass = Boolean(saved && !saved.hasP1 && matched);
		const status = pass ? 'PASS' : saved?.hasP1 ? 'FAIL' : 'UNAVAILABLE';
		const payload = outcomeSchema.parse({
			kind: 'pinned-final-review-outcome', status, stateHash, handoffHash, artifact: handoff.artifact,
			targetTreeSha: handoff.targetTreeSha, synthetic: handoff.synthetic, reviewHash: saved ? sha256(saved) : null,
			...(proof ? { governorProofHash: sha256(proof) } : {}),
		});
		store.appendEvent(createEvent({
			eventType: 'REVIEW_EVALUATED', runId, runtimeRevision, causalId: outcomeKey, input: payload, payload, now: runtime.now(),
		}));
		return pass && saved ? { snapshot: approve(saved) } : { snapshot };
	});
}
