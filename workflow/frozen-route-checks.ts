import { validateCommandAllowlist } from '../execution/tool-commands.ts';
import type { CommandPolicy } from '../host/command-policy.ts';
import { assertImplementationApprovalWithinCapability } from '../host/implementation-route-capability.ts';
import type { ImplementationRouteCapability } from '../host/implementation-route-schema.ts';
import type { DagTask, RunAuthorizationRecord } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';

type PinnedApproval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;
export type FrozenRouteCheck = { readonly argv: readonly string[]; readonly maxOutputBytes: number };
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const literalPackagePath = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/u;

export function resolveFrozenRouteChecks(
	capability: Readonly<ImplementationRouteCapability>,
	commandPolicy: CommandPolicy,
	approval: Readonly<PinnedApproval>,
	tasks: readonly Readonly<DagTask>[],
): ReadonlyMap<string, FrozenRouteCheck> {
	assertImplementationApprovalWithinCapability(approval, capability);
	if (!approval.allowedOperations.runAllowlistedCommands) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Frozen route requires approval to run named checks', {
			reason: 'CHECK_EXECUTION_NOT_AUTHORIZED',
		});
	}
	const commands = new Map(capability.checkCommands?.map(({ checkId, argv }) => [checkId, argv]));
	const outputLimits = new Map(approval.implementationDataScope.checks.map(check => [check.checkId, check.maxOutputBytes]));
	const packageIds = new Map(approval.candidateWorkspace?.map(({ path, packageId }) => [path, packageId]));
	const result = new Map<string, FrozenRouteCheck>();
	for (const task of tasks) for (const checkId of task.implementation?.checkIds ?? []) {
		const detail = { taskId: task.taskId, checkId };
		const maxOutputBytes = outputLimits.get(checkId);
		if (maxOutputBytes === undefined) {
			throw new SdlcError('TASK_PLAN_INVALID', 'Frozen task check is not approved', { ...detail, reason: 'CHECK_NOT_APPROVED' });
		}
		const argv = commands.get(checkId);
		if (!argv) {
			throw new SdlcError('TASK_PLAN_INVALID', 'Frozen task check has no host command registration', {
				...detail, reason: 'CHECK_NOT_REGISTERED',
			});
		}
		if (!result.has(checkId)) {
			try {
				validateCommandAllowlist(argv[0], argv.slice(1), [], null, commandPolicy);
			} catch (cause) {
				throw new SdlcError('TASK_PLAN_INVALID', 'Frozen task check command is not allowlisted', {
					...detail, reason: 'CHECK_COMMAND_NOT_ALLOWED',
				}, { cause });
			}
			result.set(checkId, Object.freeze({ argv: Object.freeze([...argv]), maxOutputBytes }));
		}
		if (argv[1] === '--filter') {
			const target = argv[2] ?? '';
			const approvedPackage = approval.allowedPackages.includes(task.targetPackage);
			const exactName = packageName.test(target) && target === packageIds.get(task.targetPackage);
			const exactPath = target === `./${task.targetPackage}` && literalPackagePath.test(task.targetPackage) &&
				ExactImplementationPathSchema.safeParse(task.targetPackage).success;
			if (!approvedPackage || !(exactName || exactPath)) {
				throw new SdlcError('TASK_PLAN_INVALID', 'Frozen task check package does not match the authorized task package', {
					...detail, reason: 'CHECK_PACKAGE_MISMATCH',
				});
			}
		}
	}
	return result;
}
