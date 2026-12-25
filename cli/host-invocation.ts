import { assertProjectionSafe } from '../persistence/artifacts.ts';
import { readCorrectionOffer, type CorrectionOffer } from './correction-reply.ts';
import { readPreflightRepairCard, type PreflightRepairCard } from './preflight-repair-card.ts';
import {
	HOST_APPROVAL_CHOICES,
	HOST_FORBIDDEN_FLAGS,
	HOST_HIGH_RISK_REVIEW_CHOICES,
	HOST_PLAN_CRITIC_CHOICES,
	HOST_RECONCILIATION_CHOICES,
	canonicalJson,
	sha256,
	type HostInvocationRecord,
	hostInvocationChangeSlots,
	validateHostInvocation,
} from '../policy/contracts.ts';
import { HOST_CORRECTION_CHOICES, HOST_PREFLIGHT_REPAIR_CHOICES, HOST_QUALITY_ACTIONS } from '../policy/contracts/host-invocation-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { exitCodeForContinuation } from './exit-codes.ts';
import {
	type ContinuationInputs,
	type ContinuationStateLike,
	computeContinuation,
	isInfrastructureContinuation,
} from './continuation.ts';

const RECOGNIZED_INTERRUPT_KINDS = new Set([
	'questions',
	'approval',
	'authorization',
	'plan_critic',
	'reconciliation_conflict',
	'high_risk_review',
	'quality_review',
]);

function freezeDeep<T>(value: T): Readonly<T> {
	if (!value || typeof value !== 'object') return value;
	for (const child of Object.values(value as Record<string, unknown>)) {
		freezeDeep(child);
	}
	return Object.freeze(value);
}

export interface HostInvocationStateLike extends ContinuationStateLike {
	runId?: string | null;
}

export interface HostInvocationInterruptInput {
	interruptId?: string;
	kind?: string | null;
	stateHash?: string | null;
	request?: Record<string, unknown> | null;
	payload?: Record<string, unknown> | null;
	[key: string]: unknown;
}

interface InterruptView {
	interruptId: string;
	kind: string | null;
	stateHash: string | null;
	request: Record<string, unknown> | null;
}

function requireRunId(state: HostInvocationStateLike | null | undefined): string {
	if (typeof state?.runId !== 'string' || state.runId.length === 0) {
		throw new SdlcError('INVALID_CONTRACT', 'hostInvocation requires a run id');
	}
	return state.runId;
}

function interruptView(
	pendingInterrupt: HostInvocationInterruptInput | null | undefined,
): InterruptView | null {
	if (!pendingInterrupt) return null;
	const request = pendingInterrupt.request ?? pendingInterrupt.payload ?? null;
	const kind =
		pendingInterrupt.kind ??
		(typeof request?.kind === 'string' ? request.kind : null) ??
		null;
	const stateHash =
		pendingInterrupt.stateHash ??
		(typeof request?.stateHash === 'string' ? request.stateHash : null) ??
		null;
	return {
		interruptId: pendingInterrupt.interruptId ?? '',
		kind,
		stateHash,
		request,
	};
}

function baseArgv(runId: string, command: string, extra: readonly string[] = []): string[] {
	return ['pnpm', 'run', 'agent:sdlc', '--', command, '--run', runId, ...extra, '--json'];
}

function finishCard(fields: {
	executable: boolean;
	packetConsumed: boolean;
	exitCode: number;
	argv: string[] | null;
	retryAllowed: boolean;
	responseDocument: Record<string, unknown> | null;
	responseSlots: unknown;
}): Readonly<HostInvocationRecord> {
	const value = {
		schemaVersion: '1.0.0' as const,
		executable: fields.executable,
		packetConsumed: fields.packetConsumed,
		exitCode: fields.exitCode,
		argv: fields.argv,
		forbiddenFlags: [...HOST_FORBIDDEN_FLAGS],
		retry: {
			allowed: fields.retryAllowed,
			maxAdditionalInvocations: fields.retryAllowed ? 1 : 0,
		},
		responseDocument: fields.responseDocument,
		responseSlots: fields.responseSlots,
	};
	assertProjectionSafe(JSON.stringify(value));
	const validated = validateHostInvocation(value);
	return freezeDeep(validated);
}

function consumedStop(exitCode: number): Readonly<HostInvocationRecord> {
	return finishCard({
		executable: false,
		packetConsumed: true,
		exitCode,
		argv: null,
		retryAllowed: false,
		responseDocument: null,
		responseSlots: null,
	});
}

function unrecognizedCard(exitCode: number): Readonly<HostInvocationRecord> {
	return finishCard({
		executable: false,
		packetConsumed: false,
		exitCode,
		argv: null,
		retryAllowed: false,
		responseDocument: null,
		responseSlots: null,
	});
}

function questionCard(
	runId: string,
	interrupt: InterruptView,
	exitCode: number,
): Readonly<HostInvocationRecord> {
	const rawQuestions = interrupt.request?.questions;
	const questions = Array.isArray(rawQuestions)
		? (rawQuestions as Array<{
				questionId?: unknown;
				responseKind?: unknown;
				options?: unknown;
				required?: unknown;
		  }>)
		: [];
	return finishCard({
		executable: true,
		packetConsumed: true,
		exitCode,
		argv: baseArgv(runId, 'answer', [
			'--interrupt',
			interrupt.interruptId,
			'--response-file',
			'{response-file}',
		]),
		retryAllowed: false,
		responseDocument: {
			schemaVersion: '1.0.0',
			interruptId: interrupt.interruptId,
			stateHash: interrupt.stateHash,
			answers: questions.map((question) => ({
				questionId: question.questionId,
				value: null,
			})),
		},
		responseSlots: questions.map((question) => ({
			questionId: question.questionId,
			responseKind: question.responseKind,
			options: Array.isArray(question.options) ? question.options : [],
			required: question.required,
		})),
	});
}

function approvalCard(
	runId: string,
	interrupt: InterruptView,
	exitCode: number,
): Readonly<HostInvocationRecord> {
	const approvalObj =
		interrupt.request?.approval && typeof interrupt.request.approval === 'object'
			? (interrupt.request.approval as { approvalHash?: unknown })
			: null;
	return finishCard({
		executable: true,
		packetConsumed: true,
		exitCode,
		argv: baseArgv(runId, 'resume', ['--response-file', '{response-file}']),
		retryAllowed: false,
		responseDocument: {
			schemaVersion: '1.0.0',
			interruptId: interrupt.interruptId,
			stateHash: interrupt.stateHash,
			action: null,
			approvalHash: approvalObj?.approvalHash ?? null,
			draftHash: interrupt.request?.draftHash ?? null,
			changes: [],
		},
		responseSlots: {
			field: 'action',
			choices: [...HOST_APPROVAL_CHOICES],
			changes: hostInvocationChangeSlots(),
		},
	});
}

function actionCard(
	runId: string,
	interrupt: InterruptView,
	choices: readonly string[],
	exitCode: number,
): Readonly<HostInvocationRecord> {
	return finishCard({
		executable: true,
		packetConsumed: true,
		exitCode,
		argv: baseArgv(runId, 'resume', ['--response-file', '{response-file}']),
		retryAllowed: false,
		responseDocument: {
			schemaVersion: '1.0.0',
			interruptId: interrupt.interruptId,
			stateHash: interrupt.stateHash,
			action: null,
			...(interrupt.request?.taskPlanHash
				? { taskPlanHash: interrupt.request.taskPlanHash }
				: {}),
		},
		responseSlots: {
			field: 'action',
			choices: [...choices],
		},
	});
}

function listedQualityChoices(request: Record<string, unknown> | null): string[] {
	const raw = request?.allowedActions;
	if (!Array.isArray(raw)) return [];
	const listed = new Set(raw);
	return HOST_QUALITY_ACTIONS.filter((action) => listed.has(action));
}

function qualityFindingIds(request: Record<string, unknown> | null): string[] {
	if (typeof request?.failureId === 'string') return [request.failureId];
	const findings = request?.findings;
	if (!Array.isArray(findings)) return [];
	const ids: string[] = [];
	for (const finding of findings) {
		if (!finding || typeof finding !== 'object') continue;
		const id = (finding as { findingId?: unknown }).findingId;
		if (typeof id === 'string') ids.push(id);
	}
	return ids;
}

function qualityCard(
	runId: string,
	interrupt: InterruptView,
	exitCode: number,
): Readonly<HostInvocationRecord> {
	const bindingHash = interrupt.request?.bindingHash;
	if (typeof bindingHash !== 'string' || !/^[a-f0-9]{64}$/.test(bindingHash)) {
		return unrecognizedCard(exitCode);
	}
	return finishCard({
		executable: true,
		packetConsumed: true,
		exitCode,
		argv: baseArgv(runId, 'answer', [
			'--interrupt',
			interrupt.interruptId,
			'--response-file',
			'{response-file}',
		]),
		retryAllowed: false,
		responseDocument: {
			schemaVersion: '1.0.0',
			answerId: null,
			interruptId: interrupt.interruptId,
			bindingHash,
			findingIds: qualityFindingIds(interrupt.request),
			action: null,
			rationale: null,
			evidenceHashes: [],
			correction: null,
		},
		responseSlots: {
			field: 'action',
			choices: listedQualityChoices(interrupt.request),
		},
	});
}

function correctionCard(
	runId: string,
	offer: CorrectionOffer,
	exitCode: number,
): Readonly<HostInvocationRecord> {
	const stateHash = sha256(canonicalJson({
		paths: [...offer.paths],
		taskId: offer.taskId,
		taskIdRequired: offer.taskIdRequired,
	}));
	return finishCard({
		executable: true,
		packetConsumed: true,
		exitCode,
		argv: baseArgv(runId, 'resume', ['--response-file', '{response-file}']),
		retryAllowed: false,
		responseDocument: {
			schemaVersion: '1.0.0',
			interruptId: `correction-${runId}`,
			stateHash,
			action: null,
			paths: [...offer.paths],
			taskId: offer.taskId,
			taskIdRequired: offer.taskIdRequired,
		},
		responseSlots: {
			field: 'action',
			choices: [...HOST_CORRECTION_CHOICES],
		},
	});
}

function preflightRepairCard(
	runId: string, offer: PreflightRepairCard, exitCode: number,
): Readonly<HostInvocationRecord> {
	return finishCard({
		executable: true, packetConsumed: true, exitCode,
		argv: baseArgv(runId, 'resume', ['--response-file', '{response-file}']),
		retryAllowed: false,
		responseDocument: { schemaVersion: '1.0.0', interruptId: `preflight-${offer.bindingHash.slice(0, 40)}`,
			bindingHash: offer.bindingHash, action: null },
		responseSlots: { field: 'action', choices: [...HOST_PREFLIGHT_REPAIR_CHOICES] },
	});
}

/**
 * Pure host card for one run snapshot. The host executes argv when executable
 * is true. retry.allowed does not suppress that argv; the engine enforces the
 * infrastructure cap when it records the next continuation attempt.
 */
export function projectHostInvocation(
	state: HostInvocationStateLike | null | undefined,
	{
		authorization = null,
		pendingInterrupt = null,
		continuationAttempts = 0,
		qualityAnswerRecorded = false,
		qualityRecoveryHalted = false,
		highRiskPaths = null,
		pinnedQaPending = null,
	}: {
		authorization?: { baseCommitSha?: string | null; allowedPathPrefixes?: readonly string[] | null; [key: string]: unknown } | null;
		pendingInterrupt?: HostInvocationInterruptInput | null;
		continuationAttempts?: number;
		qualityAnswerRecorded?: boolean;
		qualityRecoveryHalted?: boolean;
		highRiskPaths?: readonly string[] | null;
		pinnedQaPending?: ContinuationInputs['pinnedQaPending'];
	} = {},
): Readonly<HostInvocationRecord> {
	const continuation = computeContinuation(state, {
		authorization,
		pendingInterrupt,
		continuationAttempts,
		qualityAnswerRecorded,
		qualityRecoveryHalted,
		highRiskPaths,
		pinnedQaPending,
	});
	const exitCode = exitCodeForContinuation(continuation, state) ?? 3;
	const interrupt = interruptView(pendingInterrupt);
	const pending = !qualityAnswerRecorded && Boolean(state?.pendingInterruptId || pendingInterrupt);
	if (pending && (!interrupt?.kind || !RECOGNIZED_INTERRUPT_KINDS.has(interrupt.kind))) {
		return unrecognizedCard(exitCode);
	}
	if (continuation.action === 'stop') return consumedStop(exitCode);
	const runId = requireRunId(state);
	const repair = readPreflightRepairCard(state, authorization, highRiskPaths);
	if (repair && !pending) return preflightRepairCard(runId, repair, exitCode);
	const correction = readCorrectionOffer(state, authorization, highRiskPaths);
	if (correction && !pending) return correctionCard(runId, correction, exitCode);
	if (continuation.action === 'authorize') {
		return finishCard({
			executable: true,
			packetConsumed: true,
			exitCode,
			argv: baseArgv(runId, 'authorize'),
			retryAllowed: false,
			responseDocument: null,
			responseSlots: null,
		});
	}
	if (continuation.action === 'resume') {
		const retryAllowed =
			isInfrastructureContinuation(state) &&
			(continuationAttempts === 0 || continuationAttempts === 1);
		return finishCard({
			executable: true,
			packetConsumed: true,
			exitCode,
			argv: baseArgv(runId, 'resume'),
			retryAllowed,
			responseDocument: null,
			responseSlots: null,
		});
	}
	if (interrupt?.kind === 'authorization' && state?.implementationSelectionHash) {
		return finishCard({
			executable: true, packetConsumed: true, exitCode,
			argv: baseArgv(runId, 'resume', ['--response-file', '{response-file}']),
			retryAllowed: false,
			responseDocument: { schemaVersion: '1.0.0', interruptId: interrupt.interruptId, stateHash: interrupt.stateHash, envelope: null },
			responseSlots: { field: 'envelope' },
		});
	}
	if (interrupt?.kind === 'questions') return questionCard(runId, interrupt, exitCode);
	if (interrupt?.kind === 'approval') return approvalCard(runId, interrupt, exitCode);
	if (interrupt?.kind === 'plan_critic') {
		return actionCard(runId, interrupt, HOST_PLAN_CRITIC_CHOICES, exitCode);
	}
	if (interrupt?.kind === 'reconciliation_conflict') {
		return actionCard(runId, interrupt, HOST_RECONCILIATION_CHOICES, exitCode);
	}
	if (interrupt?.kind === 'high_risk_review') {
		return actionCard(runId, interrupt, HOST_HIGH_RISK_REVIEW_CHOICES, exitCode);
	}
	if (interrupt?.kind === 'quality_review') return qualityCard(runId, interrupt, exitCode);
	return unrecognizedCard(exitCode);
}
