import { z } from 'zod';
import {
	normalizedOperationInput, operationInputHash, type NormalizedOperationRequest,
} from '@evelbulgroz/model-usage-govenor/policy';
import { loadHostProfile } from '../host/host-profile.ts';
import {
	claimImplementationAttempt, readImplementationAttempt, readLatestTaskImplementationAttempt, repairTotals,
	type ImplementationAttemptInput,
} from '../persistence/implementation-attempts.ts';
import type { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { GIT_SHA, HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { GitCliFn } from './git-manager.ts';
import { readPinnedParentSelection } from './pinned-parent-closure.ts';
import { assertPinnedTaskBriefInRequest, type PinnedTaskBrief } from './pinned-task-brief.ts';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';

type Store = Parameters<typeof readRegisteredImplementationBinding>[0] &
	Parameters<typeof readLatestTaskImplementationAttempt>[0] & Pick<RuntimeStore, 'getGeneration'> & {
		quality: Parameters<typeof readPinnedParentSelection>[0];
		getModelOperation(operationId: string): { status?: string; errorCode?: string | null } | null;
	};
type Registration = ReturnType<typeof readRegisteredImplementationBinding>;
const KIND = 'registered-implementation-api';
const common = {
	kind: z.literal(KIND),
	operationId: z.string().min(1),
	requestHash: z.string().regex(HASH_PATTERN),
	bindingDigest: z.string().regex(HASH_PATTERN),
	stateHash: z.string().regex(HASH_PATTERN),
};
const evidence = z.discriminatedUnion('source', [
	z.strictObject({ ...common, source: z.literal('implementer'), candidateTree: z.string().regex(GIT_SHA) }),
	z.strictObject({ ...common, source: z.literal('reviewer') }),
]);
type Evidence = z.infer<typeof evidence>;

function denied(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'API operation has no authority for the current registered run phase');
}

function current(store: Store, expected: Readonly<RuntimeState>, now: Date) {
	const state = store.getRun(expected.runId);
	if (sha256(state) !== sha256(expected)) denied();
	return { state, registration: readRegisteredImplementationBinding(store, state, now) };
}

function taskAttempt(
	store: Store, state: Readonly<RuntimeState>, registration: Registration,
	taskId: string, attemptId: string, candidateTree: string,
) {
	const task = registration.plan.tasks.find(task => task.taskId === taskId);
	const claim = readLatestTaskImplementationAttempt(store, state.runId, taskId);
	if (registration.binding.transport !== 'api-call' || state.state !== 'EXECUTING_IMPLEMENTATION' ||
		task?.status !== 'in_progress' || !task.parentTreeSha || !claim ||
		claim.input.taskId !== taskId || claim.input.attemptId !== attemptId ||
		claim.input.phase !== 'task' || claim.input.runtimeRevision !== state.runtimeRevision ||
		!GIT_SHA.test(candidateTree) || /^0+$/u.test(candidateTree)) denied();
	const { digest } = readPinnedParentSelection(store.quality, state, registration.plan, taskId);
	return implementationAttempt(claim, task.parentTreeSha, candidateTree, digest, registration);
}

function implementationAttempt(
	claim: { input: ImplementationAttemptInput; debited: boolean },
	parentTree: string, candidateTree: string, parentSelectionDigest: string, registration: Registration,
) {
	return {
		taskId: claim.input.taskId, attemptId: claim.input.attemptId,
		candidateRevision: sha256({ claim: claim.input, parentTree, candidateTree, parentSelectionDigest }),
		phase: claim.debited ? 'repair' as const : 'implementation' as const,
		deadlineAtMs: registration.binding.deadlineAtMs,
	};
}

function assertOperation(
	store: Store, state: Readonly<RuntimeState>, registration: Registration,
	request: NormalizedOperationRequest, descriptor: Evidence,
) {
	const { attribution, implementationAttempt: attempt } = request;
	const { binding, ref } = registration;
	if (request.runId !== state.runId || request.consumer !== binding.consumer ||
		descriptor.operationId !== request.operationId || descriptor.requestHash !== operationInputHash(request) ||
		descriptor.stateHash !== sha256(state) || descriptor.bindingDigest !== ref.digest) denied();
	if (descriptor.source === 'implementer') {
		if (!attempt || request.implementationBindingRef?.digest !== ref.digest || request.implementationBindingRef.runId !== ref.runId ||
			request.profile !== binding.profile || request.routingConstraints.exactRouteId !== binding.routeId ||
			request.routingConstraints.preferredRouteIds.length !== 0 || request.requestedLimits.maxFailovers !== 0 ||
			attribution.nodeId !== 'minimal-executor' || attribution.roleId !== 'implementer' ||
			attribution.phase !== 'implementation' || attribution.taskId !== attempt.taskId ||
			sha256(attempt) !== sha256(taskAttempt(store, state, registration, attempt.taskId, attempt.attemptId, descriptor.candidateTree))) denied();
		return;
	}
	const generation = state.activeGeneration;
	const baseId = `${state.runId}:reviewer:g${generation}`;
	const retry = attribution.nodeAttempt === 2;
	const prior = retry ? store.getModelOperation(baseId) : null;
	const priorEvidence = retry ? readEvidence(store, state, baseId) : null;
	const candidate = generation == null ? null : store.getGeneration(state.runId, generation);
	if (state.state !== 'REVIEWING_GENERATION' || !candidate || candidate.targetTreeSha !== state.targetTreeSha ||
		candidate.baseCommitSha !== binding.baseCommitSha || !binding.criticProfiles.includes(request.profile) ||
		request.implementationBindingRef || attempt || request.routingConstraints.exactRouteId ||
		request.routingConstraints.preferredRouteIds.includes(binding.routeId) ||
		attribution.nodeId !== 'execute_reviewer' || attribution.roleId !== 'reviewer' || attribution.phase !== 'review' ||
		attribution.generation !== generation || attribution.taskId !== sha256(state.runId).slice(0, 24) ||
		request.operationId !== (retry ? `${baseId}:contract-retry-1` : baseId) ||
		(retry ? priorEvidence?.source !== 'reviewer' || priorEvidence.bindingDigest !== ref.digest ||
			priorEvidence.stateHash !== descriptor.stateHash || prior?.status !== 'failed' ||
			!['INVALID_CONTRACT', 'MODEL_OUTPUT_INVALID'].includes(prior.errorCode ?? '') :
			attribution.nodeAttempt !== 1)) denied();
}

function readEvidence(store: Store, state: Readonly<RuntimeState>, operationId: string): Evidence | null {
	const matching = store.listEvents(state.runId).filter(event => event.eventType === 'MODEL_OPERATION_REQUESTED' &&
		event.causalId === `registered-api:${operationId}`);
	const [event] = matching;
	if (matching.length !== 1 || event.runtimeRevision !== state.runtimeRevision || event.inputHash !== sha256(event.payload)) return null;
	const parsed = evidence.parse(event.payload);
	return parsed.operationId === operationId ? parsed : null;
}

function record(
	store: Store, state: Readonly<RuntimeState>, registration: Registration, request: NormalizedOperationRequest,
	source: { source: 'implementer'; candidateTree: string } | { source: 'reviewer' }, now: Date,
) {
	const payload: Evidence = {
		...source, kind: KIND, operationId: request.operationId, requestHash: operationInputHash(request),
		stateHash: sha256(state), bindingDigest: registration.ref.digest,
	};
	assertOperation(store, state, registration, request, payload);
	const causalId = `registered-api:${request.operationId}`;
	const existing = store.listEvents(state.runId).filter(event => event.eventType === 'MODEL_OPERATION_REQUESTED' && event.causalId === causalId);
	if (existing.length) {
		if (existing.length !== 1 || existing[0].runtimeRevision !== state.runtimeRevision ||
			existing[0].inputHash !== sha256(payload) || sha256(existing[0].payload) !== existing[0].inputHash) denied();
		return { disposition: 'already-recorded' as const, request };
	}
	store.appendEvent(createEvent({
		runId: state.runId, runtimeRevision: state.runtimeRevision, eventType: 'MODEL_OPERATION_REQUESTED',
		causalId, input: payload, payload, now,
	}));
	return { disposition: 'recorded' as const, request };
}

function pinRequest(
	request: NormalizedOperationRequest, registration: Registration,
	attempt: ReturnType<typeof implementationAttempt>,
) {
	return normalizedOperationInput({
		...request, profile: registration.binding.profile,
		routingConstraints: {
			...request.routingConstraints, exactRouteId: registration.binding.routeId, preferredRouteIds: [],
		},
		requestedLimits: { ...request.requestedLimits, maxFailovers: 0 },
		implementationBindingRef: registration.ref, implementationAttempt: attempt,
	});
}

// Inspecting an existing intent is not permission to record or dispatch another operation.
export function preparePinnedImplementationApi(
	store: Store, expected: Readonly<RuntimeState>, raw: unknown,
	{ attemptId, candidateTree }: { attemptId: string; candidateTree: string }, now: Date,
) {
	return store.transaction(() => {
		const { state, registration } = current(store, expected, now);
		const request = normalizedOperationInput(raw);
		if (!request.attribution.taskId || request.implementationBindingRef || request.implementationAttempt) denied();
		const existing = readEvidence(store, state, request.operationId);
		if (existing?.source !== 'implementer') denied();
		const pinned = pinRequest(request, registration,
			taskAttempt(store, state, registration, request.attribution.taskId, attemptId, candidateTree));
		return record(store, state, registration, pinned, { source: 'implementer', candidateTree }, now);
	});
}

type AssessmentPort = (
	request: NormalizedOperationRequest, authorizeAssessment: (candidate: NormalizedOperationRequest) => boolean,
) => Promise<Readonly<{ fits: true }>>;

export async function admitFirstPinnedImplementationApi(
	store: Store & Parameters<typeof claimImplementationAttempt>[0], expected: Readonly<RuntimeState>, raw: unknown,
	{ attemptId, observeCandidateTree, assess, now, rootDir, gitCli, brief }: {
		attemptId: string; observeCandidateTree: () => string; assess: AssessmentPort; now: () => Date;
		rootDir: string; gitCli?: GitCliFn; brief: PinnedTaskBrief;
	},
) {
	const request = normalizedOperationInput(raw);
	const taskId = request.attribution.taskId;
	if (!taskId || request.runId !== expected.runId || request.consumer !== 'agent-sdlc' ||
		request.implementationBindingRef || request.implementationAttempt ||
		request.attribution.nodeId !== 'minimal-executor' || request.attribution.roleId !== 'implementer' ||
		request.attribution.phase !== 'implementation') denied();
	const candidateTree = observeCandidateTree();
	if (!GIT_SHA.test(candidateTree) || /^0+$/u.test(candidateTree)) denied();
	const input = {
		runId: expected.runId, taskId, attemptId, inputTree: candidateTree,
		runtimeRevision: expected.runtimeRevision, phase: 'task' as const,
	};
	const preview = (time: Date) => {
		const { state, registration } = current(store, expected, time);
		const task = registration.plan.tasks.find(task => task.taskId === taskId);
		if (registration.binding.transport !== 'api-call' || state.state !== 'EXECUTING_IMPLEMENTATION' ||
			task?.status !== 'in_progress' || !task.parentTreeSha || readImplementationAttempt(store, state.runId, attemptId) ||
			store.listEvents(state.runId).some(event => event.eventType === 'MODEL_OPERATION_REQUESTED' &&
				event.causalId === `registered-api:${request.operationId}`)) denied();
		const totals = repairTotals(store, state.runId, taskId);
		const debited = totals.attempts > 0;
		if (debited && totals.debits >= (task.maxAutonomousRepairs ?? 2)) denied();
		const { digest: parentSelectionDigest } = readPinnedParentSelection(store.quality, state, registration.plan, taskId);
		const pinned = pinRequest(request, registration,
			implementationAttempt({ input, debited }, task.parentTreeSha, candidateTree, parentSelectionDigest, registration));
		return { totals, pinned, debited, task: { ...task, parentTreeSha: task.parentTreeSha }, approval: registration.approval,
			capabilityDigest: registration.capabilityDigest, bindingDigest: registration.ref.digest, parentSelectionDigest };
	};
	const proposed = store.transaction(() => preview(now()));
	const fingerprint = sha256(proposed);
	const readSecretPaths = () => {
		const profile = loadHostProfile(rootDir);
		const capability = profile.implementationRoutes?.routes.find(route => route.routeId === proposed.approval.implementationRouteId);
		if (!capability || sha256(capability) !== proposed.capabilityDigest) denied();
		return profile.policy?.secretPaths ?? [];
	};
	const secretPaths = readSecretPaths();
	assertPinnedTaskCandidate({ rootDir, gitCli, approval: proposed.approval, task: proposed.task, candidateTree, secretPaths });
	assertPinnedTaskBriefInRequest(brief, {
		stateHash: sha256(expected), taskId, parentTree: proposed.task.parentTreeSha, candidateTree,
		bindingDigest: proposed.bindingDigest, secretPathsHash: sha256(secretPaths), parentSelectionDigest: proposed.parentSelectionDigest,
	}, proposed.pinned);
	let open = true;
	let approved = false;
	try {
		const result = await assess(proposed.pinned, candidate => {
			try {
				if (!open || operationInputHash(candidate) !== operationInputHash(proposed.pinned)) return false;
				approved = store.transaction(() => sha256(preview(now())) === fingerprint &&
					sha256(readSecretPaths()) === sha256(secretPaths));
				return approved;
			} catch {
				return false;
			}
		});
		if (!approved || result?.fits !== true) denied();
	} finally {
		open = false;
	}
	return store.transaction(() => {
		const time = now();
		if (observeCandidateTree() !== candidateTree || sha256(preview(time)) !== fingerprint ||
			sha256(readSecretPaths()) !== sha256(secretPaths)) denied();
		const claim = claimImplementationAttempt(store, input, time);
		if (claim.disposition !== 'claimed' || claim.debited !== proposed.debited) denied();
		const { state, registration } = current(store, expected, time);
		const prepared = record(store, state, registration, proposed.pinned, { source: 'implementer', candidateTree }, time);
		if (prepared.disposition !== 'recorded') denied();
		return prepared;
	});
}

export function preparePinnedReviewerApi(store: Store, expected: Readonly<RuntimeState>, raw: unknown, now: Date) {
	return store.transaction(() => {
		const { state, registration } = current(store, expected, now);
		return record(store, state, registration, normalizedOperationInput(raw), { source: 'reviewer' }, now);
	});
}

export function authorizeRegisteredApiOperation(store: Store, request: NormalizedOperationRequest, now: Date): boolean {
	try {
		return store.transaction(() => {
			const state = store.getRun(request.runId);
			const descriptor = readEvidence(store, state, request.operationId);
			if (!descriptor) return false;
			const registration = readRegisteredImplementationBinding(store, state, now);
			assertOperation(store, state, registration, request, descriptor);
			return true;
		});
	} catch {
		return false;
	}
}
