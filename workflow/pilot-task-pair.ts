import { HASH_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { pilotActivationRegistration } from '../policy/pilot-activation-manifest.ts';
import type { PilotPlanningManifest } from '../policy/pilot-planning-manifest.ts';
import { buildCriticOperationId, computeScopeDigest } from '../review/critic-review.ts';
import { preparePilotTaskLaunchGrant, runApprovedPilotTaskArm } from './pilot-task-launch.ts';
import type { PilotPairArmState, PilotPairReview, PilotPairStop, PilotReceiptLedger } from './pilot-task-receipt.ts';

type Authorization = Parameters<typeof runApprovedPilotTaskArm>[0];
type Arm = Authorization['arm'];
type Launch = Parameters<Authorization['execute']>[0] & { runId: string; scopeId: string; registrationHash: string };
type Task = Extract<PilotPlanningManifest, { schemaVersion: '2.0.0' }>['tasks'][number];
type Registration = ReturnType<typeof pilotActivationRegistration>;
type ReceiptAttempt = PilotReceiptLedger['attempts'][number];
type Attempt = Omit<ReceiptAttempt, 'request'> & {
	attemptId: string;
	request: ReceiptAttempt['request'] & {
		registrationHash: string; deadlineAtMs: number;
	};
};
type Scope = Omit<PilotReceiptLedger, 'attempts'> & {
	attempts: readonly Attempt[];
};

function reportTime(now: () => Date): number | null {
	try {
		const n = now().getTime();
		return Number.isSafeInteger(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

/** Serial pair coordinator. The trusted owner provides the governed executors and candidate evidence. */
export async function runApprovedPilotTaskPair({
	input, approvedHash, snapshots, rootDir, gitCli, now, measure, register, inspect, executeTask, measureCandidate, review,
}: Omit<Authorization, 'arm' | 'execute' | 'snapshot'> & {
	snapshots: Record<Arm, Authorization['snapshot']>;
	register(registration: Registration, options: { requireFresh: true }): string;
	inspect(scopeId: string): Scope;
	executeTask(launch: Launch, task: Task): Promise<{ status: 'completed' | 'failed' }>;
	measureCandidate(launch: Launch): string;
	review(launch: Launch, candidateDigest: string): Promise<PilotPairReview>;
}) {
	const { grant } = preparePilotTaskLaunchGrant(input);
	const { activation } = grant;
	const { planning, budget } = activation;
	const qa = activation.reviewRoutes[0];
	if (planning.schemaVersion !== '2.0.0' || activation.reviewRoutes.length !== 1 || qa?.phase !== 'qa' ||
		snapshots.api.runId !== activation.api.runId || snapshots.codex.runId !== activation.codex.runId ||
		[snapshots.api, snapshots.codex].some(snapshot => snapshot.approvedSpecHash !== planning.approvedSpecHash ||
			snapshot.taskManifestHash !== planning.taskManifestHash)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Task pair needs both approved runs and one pinned QA route');
	}
	const { scopeId, registrationHash, deadlineAtMs } = budget;
	const registration = pilotActivationRegistration(activation);
	const read = () => {
		const scope = inspect(scopeId);
		if (scope.registrationHash !== registrationHash) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Task pair ledger registration changed');
		}
		return scope;
	};
	const requireTime = () => {
		const time = now().getTime();
		if (!Number.isFinite(time) || time >= deadlineAtMs) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Task pair deadline has elapsed');
		}
	};
	let prefix: string[] = [];
	const trustedPrefix = (attempts: readonly Attempt[]) =>
		prefix.every((hash, index) => attempts[index] && sha256(attempts[index]) === hash);
	const settled = ({ accounting, blockedByOverrun }: Scope) =>
		!blockedByOverrun && accounting.heldMicrousd === 0n && accounting.reservedMicrousd === 0n;
	const boundaryReady = () => {
		const scope = read();
		return settled(scope) && scope.attempts.length === prefix.length && trustedPrefix(scope.attempts);
	};
	const delta = (runId: string, route: { routeId: string; profile: string }, phase: 'implementation' | 'qa', mode: string) => {
		const scope = read();
		const { attempts } = scope;
		if (!settled(scope) || !trustedPrefix(attempts)) return;
		const newAttempts = attempts.slice(prefix.length);
		if (!newAttempts.length || newAttempts.some(({ request, quiescenceHash, usage }) =>
			request.runId !== runId || request.phase !== phase || request.routeId !== route.routeId ||
			request.profile !== route.profile || request.mode !== mode || request.registrationHash !== registrationHash ||
			request.deadlineAtMs > deadlineAtMs || !quiescenceHash || usage?.kind !== 'complete')) return;
		prefix = attempts.map(attempt => sha256(attempt));
		return newAttempts;
	};
	const arms: Partial<Record<Arm, PilotPairArmState>> = {};
	const armOrder = grant.armOrder ?? ['api', 'codex'] as const;
	let claimed = false;
	for (const arm of armOrder) {
		const result = await runApprovedPilotTaskArm<PilotPairStop | undefined>({
			input: grant, approvedHash, arm, snapshot: snapshots[arm], rootDir, gitCli, now, measure,
			async execute(authorized) {
				if (arm === armOrder[0]) {
					if (register(registration, { requireFresh: true }) !== registrationHash) {
						throw new SdlcError('AUTHORIZATION_INVALID', 'Task pair needs a fresh approved scope');
					}
					claimed = true;
					if (read().attempts.length) throw new SdlcError('AUTHORIZATION_INVALID', 'Task pair needs an empty approved scope');
				}
				const route = activation[arm];
				const { runId } = route;
				const launch = { ...authorized, runId, scopeId, registrationHash };
				const tasks: string[] = [];
				const state: PilotPairArmState = { tasks, startedAtMs: reportTime(now), finishedAtMs: null };
				arms[arm] = state;
				for (const task of planning.tasks) {
					requireTime();
					if (!boundaryReady()) return 'implementation-accounting';
					const output = await executeTask(launch, task);
					const mode = arm === 'api' ? 'api-call' : 'cli-segment';
					const attempts = delta(runId, route, 'implementation', mode);
					if (!attempts) return 'implementation-accounting';
					if (output.status === 'failed') {
						state.terminalTaskFailure = task.taskId;
						return;
					}
					if (output.status !== 'completed') return 'implementation-evidence';
					if (attempts.some(({ modelIdentity }) => modelIdentity?.model !== route.model ||
						(arm === 'api' ? modelIdentity.exchangeCount !== 1 : modelIdentity.exchangeCount < 1))) {
						return 'implementation-identity';
					}
					tasks.push(task.taskId);
				}
				requireTime();
				if (!boundaryReady()) return 'qa-accounting';
				const candidateDigest = measureCandidate(launch);
				if (!HASH_PATTERN.test(candidateDigest)) return 'candidate-evidence';
				const receipt = await review(launch, candidateDigest);
				const attempts = delta(runId, qa, 'qa', 'api-call');
				const row = attempts?.[0];
				const approvedReviewId = buildCriticOperationId({
					runId, phase: 'qa', scopeDigest: computeScopeDigest(receipt.artifactHash), generation: 0,
				});
				if (attempts?.length !== 1 || !row || receipt.status !== 'PASS' && receipt.status !== 'FAIL' ||
					receipt.candidateDigest !== candidateDigest || measureCandidate(launch) !== candidateDigest ||
					!HASH_PATTERN.test(receipt.artifactHash) || receipt.operationId !== row.request.operationId ||
					receipt.operationId !== approvedReviewId ||
					receipt.settlementHash !== row.quiescenceHash || receipt.vendor !== qa.vendor || receipt.model !== qa.model) {
					return 'qa-evidence';
				}
				const { status, artifactHash, operationId, settlementHash, vendor, model, packageEvidence } = receipt;
				state.review = {
					status, candidateDigest, artifactHash, operationId, settlementHash, vendor, model,
					...(packageEvidence ? { packageEvidence: { evidenceHash: packageEvidence.evidenceHash, caseIds: [...packageEvidence.caseIds] } } : {}),
				};
			},
		}).catch((error: unknown) => {
			if (!claimed) throw error;
			return 'execution-interrupted' as const;
		});
		const state = arms[arm];
		if (state) {
			const end = reportTime(now);
			state.finishedAtMs = state.startedAtMs !== null && end !== null && end >= state.startedAtMs ? end : null;
		}
		if (result) return { status: 'blocked', arm, reason: result, scopeId, arms, scoreable: false } as const;
	}
	return { status: 'completed', scopeId, arms, scoreable: false } as const;
}
