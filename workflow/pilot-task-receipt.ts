import { z } from 'zod';
import { canonicalJson, GIT_SHA, HASH_PATTERN, RUN_ID_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { pilotActivationRegistration, validatePilotActivationManifest } from '../policy/pilot-activation-manifest.ts';

const Hash = z.string().regex(HASH_PATTERN);
const Arm = z.enum(['api', 'codex']);
const Task = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u);
const Amount = z.number().int().nonnegative().nullable();
const Time = z.number().int().nonnegative().nullable();
export const PilotPairStop = z.enum([
	'implementation-accounting', 'implementation-evidence', 'implementation-identity', 'qa-accounting',
	'candidate-evidence', 'qa-evidence', 'execution-interrupted',
]);
export const PilotPairReview = z.strictObject({
	status: z.enum(['PASS', 'FAIL']),
	candidateDigest: Hash,
	artifactHash: Hash,
	operationId: Id,
	settlementHash: Hash,
	vendor: Id,
	model: Id,
	packageEvidence: z.strictObject({
		evidenceHash: Hash,
		caseIds: z.array(z.string().regex(/^AC-\d+\.\d+$/u)).min(1).max(128),
	}).optional(),
});
const ArmState = z.strictObject({
	tasks: z.array(Task).max(64),
	startedAtMs: Time,
	finishedAtMs: Time,
	review: PilotPairReview.optional(),
	terminalTaskFailure: Task.optional(),
});
const Ledger = z.strictObject({
	registrationHash: Hash,
	blockedByOverrun: z.boolean(),
	estimatedMicrousd: Amount,
	reservedMicrousd: Amount,
	heldMicrousd: Amount,
	operations: z.array(z.strictObject({
		runId: z.string().regex(RUN_ID_PATTERN),
		operationId: Id,
		phase: z.enum(['implementation', 'qa']),
		profile: Id,
		routeId: Id,
		mode: z.enum(['api-call', 'cli-segment']),
		settlementHash: Hash.nullable(),
		estimatedMicrousd: Amount,
		reservationMicrousd: Amount,
		startedAtMs: Time,
		finishedAtMs: Time,
		usageCompleteness: z.enum(['missing', 'partial', 'complete', 'proven-no-execution']),
		modelObservation: z.strictObject({ model: Id, exchangeCount: z.number().int().positive(), bindingHash: Hash }).nullable(),
	})).max(1024),
});
const Common = {
	kind: z.literal('pilot-task-pair-receipt'),
	schemaVersion: z.literal('1.0.0'),
	approvalHash: Hash,
	manifestHash: Hash,
	engineRevision: z.string().regex(GIT_SHA),
	governorRevision: z.string().regex(GIT_SHA),
	armOrder: z.tuple([Arm, Arm]).refine(([first, second]) => first !== second),
	scopeId: Id,
	arms: z.partialRecord(Arm, ArmState),
	ledger: Ledger.nullable(),
	scoreable: z.literal(false),
};
export const PilotTaskPairReceipt = z.discriminatedUnion('status', [
	z.strictObject({ ...Common, status: z.literal('completed') }),
	z.strictObject({ ...Common, status: z.literal('blocked'), arm: Arm, reason: PilotPairStop }),
]);

export type PilotPairReview = z.infer<typeof PilotPairReview>;
export type PilotPairArmState = z.infer<typeof ArmState>;
export type PilotPairStop = z.infer<typeof PilotPairStop>;

type UsageEvidence = { kind: string; estimatedMicrousd?: number };
type ModelEvidence = { model: string; exchangeCount: number; bindingHash?: string };
export type PilotReceiptLedger = {
	registrationHash: string;
	blockedByOverrun: boolean;
	accounting: { estimatedMicrousd?: bigint; reservedMicrousd: bigint; heldMicrousd: bigint };
	attempts: readonly {
		request: { runId: string; operationId: string; phase: string; profile: string; routeId: string; mode: string; estimatedMicrousd?: number };
		timing?: { startedAtMs: number; finishedAtMs?: number };
		quiescenceHash?: string;
		usage?: UsageEvidence;
		modelIdentity?: ModelEvidence;
	}[];
};

function safeAmount(value: bigint | undefined) {
	const n = Number(value);
	return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function capturePilotReceiptLedger(read: () => PilotReceiptLedger, registrationHash: string) {
	try {
		const { blockedByOverrun, accounting, attempts, registrationHash: actual } = read();
		if (actual !== registrationHash || attempts.length > 1024) return null;
		const ledger = Ledger.safeParse({
			registrationHash, blockedByOverrun,
			estimatedMicrousd: safeAmount(accounting.estimatedMicrousd),
			reservedMicrousd: safeAmount(accounting.reservedMicrousd),
			heldMicrousd: safeAmount(accounting.heldMicrousd),
			operations: attempts.map(({ request, quiescenceHash, usage, modelIdentity, timing }) => ({
				runId: request.runId, operationId: request.operationId, phase: request.phase, profile: request.profile,
				routeId: request.routeId, mode: request.mode, settlementHash: quiescenceHash ?? null,
				estimatedMicrousd: usage?.estimatedMicrousd ?? null, usageCompleteness: usage?.kind ?? 'missing',
				reservationMicrousd: request.estimatedMicrousd ?? null,
				startedAtMs: timing?.startedAtMs ?? null, finishedAtMs: timing?.finishedAtMs ?? null,
				modelObservation: modelIdentity?.bindingHash ? {
					model: modelIdentity.model, exchangeCount: modelIdentity.exchangeCount, bindingHash: modelIdentity.bindingHash,
				} : null,
			})),
		});
		return ledger.success ? ledger.data : null;
	} catch {
		return null;
	}
}

/** Project only recorded evidence. A task pair cannot attest canonical delivery readiness or effort. */
export function projectPilotTaskReceipt({
	receipt, receiptHash, approvedGrantHash, manifest,
}: {
	receipt: unknown;
	receiptHash: string;
	approvedGrantHash: string;
	manifest: unknown;
}) {
	const parsed = PilotTaskPairReceipt.safeParse(receipt);
	const activation = validatePilotActivationManifest(manifest);
	const { planning, budget } = activation;
	if (!parsed.success || !HASH_PATTERN.test(receiptHash) || planning.schemaVersion !== '2.0.0') {
		throw new SdlcError('INVALID_CONTRACT', 'Expected a versioned pilot task receipt and v2 plan');
	}
	const record = parsed.data;
	if (sha256(`${canonicalJson(record)}\n`) !== receiptHash || record.approvalHash !== approvedGrantHash ||
		record.manifestHash !== sha256(activation) || record.scopeId !== budget.scopeId) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot receipt does not match the retained artifact or approved grant');
	}
	const registration = pilotActivationRegistration(activation);
	const taskIds = planning.tasks.map(({ taskId }) => taskId);
	if (record.status === 'completed' ? record.armOrder.some(arm => !record.arms[arm]) :
		record.arm === record.armOrder[0] && record.arms[record.armOrder[1]]) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot receipt has unexpected arm coverage');
	}
	const seen = new Set<string>();
	if (record.ledger && (record.ledger.registrationHash !== budget.registrationHash ||
		record.ledger.operations.some(op => {
			const key = `${op.runId}\0${op.operationId}`;
			if (seen.has(key)) return true;
			seen.add(key);
			if (op.finishedAtMs !== null && (op.startedAtMs === null || op.finishedAtMs < op.startedAtMs || !op.settlementHash)) {
				return true;
			}
			return !registration.members.some(member => member.runId === op.runId && member.mode === op.mode &&
				member.phase === op.phase && member.profile === op.profile && member.routeId === op.routeId);
		}))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot receipt ledger contains unapproved or duplicate operations');
	}
	const arms = record.armOrder.map(arm => {
		const state = record.arms[arm];
		const halted = record.status === 'blocked' && record.arm === arm;
		if (!state) return null;
		const review = state.review;
		if (state.tasks.some((task, index) => task !== taskIds[index]) ||
			(state.terminalTaskFailure && state.terminalTaskFailure !== taskIds[state.tasks.length]) ||
			(review && (halted || state.tasks.length !== taskIds.length || state.terminalTaskFailure)) ||
			(record.status === 'completed' && !state.terminalTaskFailure && !review) ||
			(state.startedAtMs !== null && state.finishedAtMs !== null && state.startedAtMs > state.finishedAtMs)) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot receipt arm does not match approved task order');
		}
		if (review) {
			const qa = activation.reviewRoutes.find(route => route.phase === 'qa');
			if (!qa || qa.vendor !== review.vendor || qa.model !== review.model ||
				(record.ledger && !record.ledger.operations.some(op => op.runId === activation[arm].runId &&
					op.operationId === review.operationId && op.phase === 'qa' && op.usageCompleteness === 'complete' &&
					op.settlementHash === review.settlementHash && op.routeId === qa.routeId && op.profile === qa.profile))) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot receipt review does not match its QA route or settlement');
			}
		}
		const terminal = halted ? { state: 'blocked', reason: record.reason } as const :
			state.terminalTaskFailure ? { state: 'failed', reason: 'implementation-failed' } as const :
				state.review?.status === 'FAIL' ? { state: 'failed', reason: 'review' } as const :
					state.review?.status === 'PASS' ? { state: 'qa-passed', reason: null } as const : null;
		return { arm, runId: activation[arm].runId, ...state, terminal };
	});
	return {
		kind: 'host-pilot-receipt-projection', schemaVersion: '1.0.0', receiptHash,
		approvalHash: record.approvalHash, manifestHash: record.manifestHash,
		engineRevision: record.engineRevision, governorRevision: record.governorRevision,
		scopeId: record.scopeId, armOrder: record.armOrder, arms,
		pairHalt: record.status === 'blocked' ? { arm: record.arm, reason: record.reason } : null,
		budget: record.ledger ? {
			...record.ledger, billedMicrousd: null,
			operations: record.ledger.operations.map(op => ({
				...op, billedMicrousd: null, physicalCalls: null,
				overrun: op.estimatedMicrousd === null || op.reservationMicrousd === null
					? null : op.estimatedMicrousd > op.reservationMicrousd,
			})),
		} : null,
		scoreable: false,
	} as const;
}
