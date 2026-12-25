// Pure continuation decision. No status file, host card, or store I/O.
import { type ContinuationRecord, type RuntimeEvent, type RuntimeState, sha256, validateContinuation } from '../policy/contracts.ts';
import { isGovernorRecoverableError } from '../policy/errors.ts';
import { readCorrectionOffer } from './correction-reply.ts';
import { readPreflightRepairCard } from './preflight-repair-card.ts';

export interface ContinuationStateLike {
	state?: string | null;
	runId?: string | null;
	runtimeRevision?: number | null;
	targetTreeSha?: string | null;
	blockedReason?: string | null;
	pendingInterruptId?: string | null;
	implementationSelectionHash?: string | null;
	lastError?: {
		code?: string | null;
		executionProvenFalse?: boolean | null;
		metadata?: Record<string, unknown> | null;
	} | null;
}

export function isRunDeadlineHalt(state: ContinuationStateLike | null | undefined): boolean {
	if (!state || state.state !== 'BLOCKED') return false;
	return (
		state.blockedReason === 'GOVERNOR_RUN_DEADLINE_EXPIRED' ||
		state.lastError?.code === 'GOVERNOR_RUN_DEADLINE_EXPIRED'
	);
}

export function isInfrastructureContinuation(
	state: ContinuationStateLike | null | undefined,
): boolean {
	if (!state || state.state !== 'BLOCKED') return false;
	if (isRunDeadlineHalt(state)) return false;
	if (state.blockedReason === 'HYDRATION_FAILED') return true;
	if (
		state.blockedReason === 'GOVERNOR_ROUTES_EXHAUSTED' ||
		state.lastError?.code === 'GOVERNOR_ROUTES_EXHAUSTED'
	) {
		return true;
	}
	const provenFalse = Boolean(
		state.lastError?.executionProvenFalse || state.lastError?.metadata?.executionProvenFalse,
	);
	if (!provenFalse) return false;
	const blockedReason = state.blockedReason ?? '';
	const lastErrorCode = state.lastError?.code ?? '';
	return (
		isGovernorRecoverableError(state.lastError) ||
		[
			'QUOTA_EXCEEDED',
			'RATE_LIMITED',
			'TIMEOUT',
			'TRANSPORT_ERROR',
			'GOVERNOR_UNAVAILABLE',
		].includes(blockedReason) ||
		['QUOTA_EXCEEDED', 'RATE_LIMITED', 'TIMEOUT', 'TRANSPORT_ERROR'].includes(lastErrorCode)
	);
}

export interface ContinuationInterruptLike {
	interruptId?: string;
	kind?: string | null;
	status?: string | null;
	stateHash?: string | null;
	request?: Record<string, unknown> | null;
	payload?: Record<string, unknown> | null;
	[key: string]: unknown;
}

export interface ContinuationInputs {
	authorization?: {
		baseCommitSha?: string | null;
		allowedPathPrefixes?: readonly string[] | null;
		[key: string]: unknown;
	} | null;
	pendingInterrupt?: ContinuationInterruptLike | null;
	continuationAttempts?: number;
	qualityAnswerRecorded?: boolean;
	qualityRecoveryHalted?: boolean;
	highRiskPaths?: readonly string[] | null;
	pinnedQaPending?: PinnedQaStop | null;
}

type PinnedQaStop = 'PINNED_QA_HANDOFF_PENDING' | 'PINNED_PREFLIGHT_HANDOFF_PENDING' | 'PINNED_PREFLIGHT_QUALIFIED' | 'CANONICAL_PREFLIGHT_BOUND' | 'HALTED';

export function pinnedQaPending(
	store: { listEvents(runId: string): readonly Readonly<RuntimeEvent>[] },
	state: Readonly<RuntimeState>,
): PinnedQaStop | null {
	if (!state.implementationSelectionHash || !['EXECUTING_IMPLEMENTATION', 'REVIEWING_QA', 'VERIFYING_PREFLIGHT'].includes(state.state)) return null;
	const stateHash = sha256(state);
	const events = store.listEvents(state.runId).filter(event => event.runtimeRevision === state.runtimeRevision &&
		event.payload.stateHash === stateHash && event.inputHash === sha256(event.payload));
	if (state.state === 'EXECUTING_IMPLEMENTATION') {
		if (events.some(event => event.eventType === 'MODEL_OPERATION_COMPLETED' &&
			event.payload.kind === 'pinned-segment-recovery')) return 'HALTED';
		return events.some(event => event.eventType === 'VERIFICATION_PASSED' && event.payload.kind === 'pinned-task-command')
			? 'PINNED_QA_HANDOFF_PENDING' : null;
	}
	if (state.state === 'VERIFYING_PREFLIGHT') {
		if (state.preflightBindingArtifact) {
			const passed = store.listEvents(state.runId).filter(event => event.runtimeRevision === state.runtimeRevision &&
				event.eventType === 'VERIFICATION_PASSED' && event.payload.kind === 'pinned-canonical-preflight' &&
				event.stateHash === stateHash && event.outputHash === sha256(event.payload) &&
				event.payload.artifact === state.preflightBindingArtifact && event.payload.status === 'OK' &&
				event.payload.targetTreeSha === state.targetTreeSha);
			return passed.length === 1 ? null : 'HALTED';
		}
		if (events.some(event => event.payload.kind === 'pinned-canonical-preflight' ||
			event.payload.kind === 'pinned-canonical-preflight-admission')) return 'HALTED';
		const qualified = (payload: { synthetic?: unknown; governorProofHash?: unknown }) => payload.synthetic === true ||
			(payload.synthetic === false && typeof payload.governorProofHash === 'string');
		const bound = events.filter(event => event.payload.qualityCheckpointBindingHash === state.qualityCheckpointBindingHash &&
			qualified(event.payload));
		const admissions = bound.filter(event => event.eventType === 'TOOL_EXECUTION_REQUESTED' &&
			event.payload.kind === 'pinned-preflight-admission');
		const outcomes = bound.filter(event => event.payload.kind === 'pinned-preflight-qualification');
		if (!admissions.length && !outcomes.length) return null;
		return admissions.length === 1 && outcomes.length === 1 && outcomes[0].eventType === 'TOOL_EXECUTION_COMPLETED' &&
			outcomes[0].payload.status === 'PASS' && `${outcomes[0].causalId}-admission` === admissions[0].causalId &&
			['qaOutcomeHash', 'preflightPlanHash', 'coverageHash', 'qualityCheckpointTreeSha']
				.every(key => typeof outcomes[0].payload[key] === 'string' && outcomes[0].payload[key] === admissions[0].payload[key]) &&
			outcomes[0].payload.qualityCheckpointTreeSha === state.qualityCheckpointTreeSha &&
			outcomes[0].payload.synthetic === admissions[0].payload.synthetic &&
			outcomes[0].payload.governorProofHash === admissions[0].payload.governorProofHash
			? 'PINNED_PREFLIGHT_QUALIFIED' : 'HALTED';
	}
	if (state.state === 'REVIEWING_QA' && state.preflightBindingArtifact) {
		const recorded = store.listEvents(state.runId);
		const handoff = recorded.filter(event => event.eventType === 'VERIFICATION_PREPARED' &&
			event.payload.kind === 'pinned-final-review-handoff' && event.runtimeRevision === state.runtimeRevision &&
			event.stateHash === stateHash && event.payload.artifact === state.preflightBindingArtifact);
		const finalOutcomes = recorded.filter(event => event.payload.kind === 'pinned-final-review-outcome' &&
			event.payload.artifact === state.preflightBindingArtifact);
		if (handoff.length === 1 && (finalOutcomes.length === 0 || (finalOutcomes.length === 1 &&
			finalOutcomes[0].payload.status === 'PASS' && finalOutcomes[0].payload.targetTreeSha === state.targetTreeSha))) {
			return null;
		}
		return 'HALTED';
	}
	const outcomes = events.filter(event => event.eventType === 'REVIEW_EVALUATED' &&
		event.payload.kind === 'pinned-slice-qa-outcome' && typeof event.payload.synthetic === 'boolean' &&
		event.payload.qualityCheckpointBindingHash === state.qualityCheckpointBindingHash);
	if (!outcomes.length) return null;
	const payload = outcomes[0].payload;
	return outcomes.length === 1 && payload.status === 'PASS' &&
		(payload.synthetic === true || typeof payload.governorProofHash === 'string')
		? 'PINNED_PREFLIGHT_HANDOFF_PENDING' : 'HALTED';
}

export function computeContinuation(
	state: ContinuationStateLike | null | undefined,
	{
		authorization = null,
		pendingInterrupt = null,
		continuationAttempts = 0,
		qualityAnswerRecorded = false,
		qualityRecoveryHalted = false,
		highRiskPaths = null,
		pinnedQaPending = null,
	}: ContinuationInputs = {},
): Readonly<ContinuationRecord> {
	if (!state) {
		return validateContinuation({ action: 'stop', reason: 'HALTED' });
	}

	if (state.state === 'READY_FOR_GIT_APPROVAL') {
		return validateContinuation({ action: 'stop', reason: 'GIT_APPROVAL' });
	}
	if (state.state === 'DONE') {
		return validateContinuation({ action: 'stop', reason: 'COMPLETE' });
	}

	if (state.state === 'CANCELLED' || state.state === 'SPEC_REJECTED') {
		return validateContinuation({ action: 'stop', reason: 'HALTED' });
	}
	if (qualityAnswerRecorded) {
		return validateContinuation(qualityRecoveryHalted || state.lastError?.metadata?.qualityRecoveryAllowed === false
			? { action: 'stop', reason: 'HALTED' }
			: { action: 'resume', reason: 'INFRASTRUCTURE_RETRY' });
	}

	if (state.pendingInterruptId || pendingInterrupt) {
		const kind = pendingInterrupt?.kind;
		if (kind === 'authorization' || state.state === 'WAITING_FOR_AUTHORIZATION') {
			if (state.implementationSelectionHash) {
				const request = pendingInterrupt?.request ?? pendingInterrupt?.payload;
				return request?.implementationRoute && kind === 'authorization'
					? validateContinuation({ action: 'answer', reason: 'HUMAN_RESPONSE_REQUIRED' })
					: validateContinuation({ action: 'stop', reason: 'HALTED' });
			}
			return validateContinuation({ action: 'authorize', reason: 'AUTHORIZATION_REQUIRED' });
		}
		return validateContinuation({ action: 'answer', reason: 'HUMAN_RESPONSE_REQUIRED' });
	}

	if (state.state === 'WAITING_FOR_AUTHORIZATION') {
		if (state.implementationSelectionHash) return validateContinuation({ action: 'stop', reason: 'HALTED' });
		return validateContinuation({ action: 'authorize', reason: 'AUTHORIZATION_REQUIRED' });
	}
	if (state.state === 'SPEC_APPROVED' && !authorization && !state.implementationSelectionHash) {
		return validateContinuation({ action: 'authorize', reason: 'AUTHORIZATION_REQUIRED' });
	}

	if (state.state === 'BUDGET_EXHAUSTED') {
		return validateContinuation({ action: 'stop', reason: 'HALTED' });
	}
	if (state.implementationSelectionHash && pinnedQaPending) {
		return validateContinuation({ action: 'stop', reason: pinnedQaPending });
	}

	if (state.state === 'BLOCKED') {
		if (isInfrastructureContinuation(state)) {
			if (continuationAttempts >= 2) {
				return validateContinuation({ action: 'stop', reason: 'HALTED' });
			}
			return validateContinuation({ action: 'resume', reason: 'INFRASTRUCTURE_RETRY' });
		}
		return validateContinuation({ action: 'stop', reason: 'HALTED' });
	}

	if (state.state === 'FAILED' || state.state === 'ESCALATED') {
		if (readPreflightRepairCard(state, authorization, highRiskPaths)) {
			return validateContinuation({ action: 'answer', reason: 'HUMAN_RESPONSE_REQUIRED' });
		}
		if (readCorrectionOffer(state, authorization, highRiskPaths)) {
			return validateContinuation({ action: 'answer', reason: 'HUMAN_RESPONSE_REQUIRED' });
		}
		return validateContinuation({ action: 'stop', reason: 'HALTED' });
	}

	return validateContinuation({ action: 'resume', reason: 'INFRASTRUCTURE_RETRY' });
}
