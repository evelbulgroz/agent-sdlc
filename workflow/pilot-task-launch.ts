import { z } from 'zod';
import { GIT_SHA, sha256 } from '../policy/contracts/primitives.ts';
import { Hash } from '../policy/contracts/quality-primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { PilotActivationManifestSchema } from '../policy/pilot-activation-manifest.ts';
import { preparePilotActivation } from './pilot-activation.ts';

const sourcePins = z.strictObject({
	engineCommit: z.string().regex(GIT_SHA),
	governorCommit: z.string().regex(GIT_SHA),
	baseContextHash: Hash,
	codexCompanionSha256: Hash,
	hostVerificationHash: Hash.optional(),
});
const grantSchema = z.strictObject({
	kind: z.literal('pilot-task-launch'),
	schemaVersion: z.literal('1.0.0'),
	activation: PilotActivationManifestSchema,
	pins: sourcePins,
	armOrder: z.tuple([z.enum(['api', 'codex']), z.enum(['api', 'codex'])])
		.refine(([first, second]) => first !== second).optional(),
	codexTaskReservations: z.array(z.strictObject({
		taskId: z.string(),
		estimatedMicrousd: z.number().int().positive(),
	})).min(1).max(64).optional(),
	acceptEstimatedNotHardBillingCap: z.literal(true),
});

export function preparePilotTaskLaunchGrant(input: unknown) {
	const grant = grantSchema.safeParse(input);
	if (!grant.success) {
		throw new SdlcError('INVALID_CONTRACT', 'Task launch requires a v2 plan and an explicit estimated-cost grant');
	}
	const { activation, codexTaskReservations } = grant.data;
	const { planning } = activation;
	const codexTotal = codexTaskReservations?.reduce((sum, entry) => sum + BigInt(entry.estimatedMicrousd), 0n) ?? 0n;
	if (planning.schemaVersion !== '2.0.0') {
		throw new SdlcError('INVALID_CONTRACT', 'Task launch requires a v2 plan and an explicit estimated-cost grant');
	}
	if (codexTaskReservations && (
		codexTaskReservations.length !== planning.tasks.length ||
		codexTaskReservations.some((entry, index) => entry.taskId !== planning.tasks[index]?.taskId) ||
		codexTotal >= BigInt(activation.budget.ceilingMicrousd) ||
		(activation.budget.armBudgets && codexTotal > BigInt(activation.budget.armBudgets.codex.implementationMicrousd))
	)) {
		throw new SdlcError('INVALID_CONTRACT', 'Codex task reservations must match the task order and leave room for API and QA estimates');
	}
	return { grant: grant.data, approvalHash: sha256(grant.data) };
}

type Activation = Parameters<typeof preparePilotActivation>[0];
type Arm = Activation['approval']['arm'];
type Measurement = Omit<z.infer<typeof sourcePins>, 'baseContextHash'> & {
	effectivePolicyHash: string;
	codexExecutableSha256: string;
	codexLaunchConfigHash: string;
};

/** Internal launch boundary; only a trusted operator may supply approvedHash and the measured runtime. */
export async function runApprovedPilotTaskArm<T>({
	input, approvedHash, arm, snapshot, rootDir, gitCli, now, measure, execute,
}: Pick<Activation, 'rootDir' | 'gitCli' | 'snapshot'> & {
	input: unknown;
	approvedHash: string;
	arm: Arm;
	now: () => Date;
	measure: () => Promise<Measurement>;
	execute: (launch: {
		grant: ReturnType<typeof preparePilotTaskLaunchGrant>['grant'];
		approvalHash: string;
		baseContext: NonNullable<ReturnType<typeof preparePilotActivation>['baseContext']>;
		arm: Arm;
	}) => Promise<T>;
}): Promise<T> {
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(input);
	const { activation, pins } = grant;
	if (approvedHash !== approvalHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Task launch needs the separate approved grant digest');
	}
	const prepare = () => preparePilotActivation({
		input: activation, approval: { manifestHash: sha256(activation), arm, runId: snapshot.runId },
		snapshot, rootDir, gitCli, now: now(),
	});
	const previous = prepare();
	if (previous.baseContext?.inventoryHash !== pins.baseContextHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Task launch base inventory differs from approval');
	}
	const measured = await measure();
	if (measured.engineCommit !== pins.engineCommit || measured.governorCommit !== pins.governorCommit ||
		measured.codexCompanionSha256 !== pins.codexCompanionSha256 ||
		measured.codexExecutableSha256 !== activation.codex.executableSha256 ||
		measured.codexLaunchConfigHash !== activation.codex.launchConfigHash ||
		measured.effectivePolicyHash !== activation.policy.effectivePolicyHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Task launch source, runtime or policy pins differ from approval');
	}
	const { baseContext } = prepare();
	if (baseContext?.inventoryHash !== pins.baseContextHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Task launch base inventory changed during preparation');
	}
	return execute({ grant, approvalHash, baseContext, arm });
}
