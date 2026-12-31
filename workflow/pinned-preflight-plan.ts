import { materializeClosureTree } from '../execution/eligible-closure.ts';
import { mapCandidatePackages, validateCandidateCoverage } from '../host/candidate-coverage.ts';
import { resolveCommandPolicy } from '../host/command-policy.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { selectPreparationPlan } from '../host/verification-preparation.ts';
import type { RuntimeState } from '../policy/contracts.ts';
import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { pinnedClosureGit } from './pinned-parent-closure.ts';
import { resolveHydrationPlan } from './hydration-steps.ts';
import { readBoundedGitNames } from './pinned-preflight-source.ts';
import type { CheckpointQualityContext } from './quality-context.ts';
import { createRouteGitReader } from './route-base-tree.ts';

function deny(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned preflight requires an approved exit-only host verifier for the complete candidate', {
		reason: 'PINNED_PREFLIGHT_PLAN_UNAVAILABLE',
	});
}

type CandidateTask = {
	readonly taskId: string;
	readonly sliceId?: string | null;
	readonly status?: string;
	readonly targetPackage?: string;
	readonly targetTreeSha?: string | null;
	readonly generatorCommand?: unknown;
	readonly generatedOutputs?: readonly unknown[] | null;
	readonly dependencyMutations?: readonly unknown[] | null;
};

/** The full integration order once every task is completed and the last task belongs to ownerId.
 *  Any earlier slice returns null. An enabling slice that is last therefore makes preflight deny for the slices before it. */
export function pinnedCandidateTasks<T extends CandidateTask>(
	plan: { readonly tasks: readonly T[]; readonly integrationOrder: readonly string[] },
	ownerId: string | null,
): T[] | null {
	const order = plan.integrationOrder;
	const tasks = order.map(id => plan.tasks.find(task => task.taskId === id));
	const last = tasks.at(-1);
	if (!ownerId || !last || tasks.some(task => !task) || tasks.length !== plan.tasks.length || last.sliceId !== ownerId) return null;
	const ordered = tasks as T[];
	if (ordered.some(task => task.status !== 'completed' || task.generatorCommand || task.generatedOutputs?.length ||
		task.dependencyMutations?.length)) return null;
	return ordered;
}

export function pinnedPreflightPlan(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, context: CheckpointQualityContext) {
	const { binding } = context.closure;
	const { plan, capabilityDigest, ref, binding: route } = readRegisteredImplementationBinding(runtime.runtimeStore, snapshot, runtime.now());
	const approval = getSelectedApproval(runtime, snapshot);
	const profile = loadHostProfile(runtime.rootDir);
	const capability = profile.implementationRoutes?.routes.find(route => route.routeId === approval.implementationRouteId);
	const tasks = pinnedCandidateTasks(plan, binding.ownerId);
	const task = tasks?.at(-1);
	const { verify } = profile;
	const hostPreflight = capability?.hostPreflight;
	if (!capability || sha256(capability) !== capabilityDigest || !tasks || !task?.targetPackage ||
		task.targetTreeSha !== binding.treeSha || context.closure.status !== 'accepted' || binding.checkpointKind !== 'slice' ||
		(!hostPreflight && (verify.resultPath || verify.coverage?.mode !== 'all' || approval.candidateCoverage?.mode !== 'all'))) return deny();
	if (hostPreflight && verify.coverage?.mode !== approval.candidateCoverage?.mode) return deny();
	const packages = [...new Set(tasks.map(entry => entry.targetPackage).filter((pkg): pkg is string => typeof pkg === 'string'))];
	const preparation = selectPreparationPlan(profile.verificationPreparation, packages);
	const targetPackage = packages.length === 1 ? packages[0] : undefined;
	const argv = verify.argv.map(token => token.replaceAll('{baseSha}', approval.baseCommitSha));
	if (hostPreflight) return hostPreflightPlan({
		runtime, profile, approval, binding, ref, route, tasks, preparation, targetPackage, argv, hostPreflight, verify,
	});
	const checks = [...resolveFrozenRouteChecks(capability, resolveCommandPolicy(profile), approval, tasks)]
		.filter(([, check]) => sha256(check.argv) === sha256(argv));
	if (checks.length !== 1) return deny();
	const [[checkId, check]] = checks;
	const baseTreeSha = createRouteGitReader(runtime.rootDir, runtime.gitCli)(
		['rev-parse', '--verify', `${binding.baseCommitSha}^{tree}`],
	).toString('ascii').trim();
	if (materializeClosureTree({ baseTreeSha, tasks, rootDir: runtime.rootDir,
		gitCli: pinnedClosureGit(runtime.gitCli) }) !== binding.treeSha) return deny();
	const paths = readBoundedGitNames(runtime, binding.baseCommitSha, binding.treeSha);
	const coverage = validateCandidateCoverage({
		coverage: verify.coverage, candidateTreeSha: binding.treeSha, result: {},
		...mapCandidatePackages({ changedPaths: paths, candidateWorkspace: approval.candidateWorkspace ?? [],
			allowedPackages: approval.allowedPackages, allowedPathPrefixes: approval.allowedPathPrefixes }),
	});
	if (!paths.length || !coverage.ok) return deny();
	return {
		...(preparation.selectionHash && targetPackage ? { preparationSelectionHash: preparation.selectionHash, targetPackage } : {}),
		bindingDigest: ref.digest, checkId, argv: check.argv, maxOutputBytes: check.maxOutputBytes,
		verify, paths, allowedPathPrefixes: approval.allowedPathPrefixes, validatedPackages: coverage.validatedPackages,
		deadlineAtMs: Math.min(Date.parse(approval.expiresAt), route.deadlineAtMs),
		secretPaths: profile.policy?.secretPaths ?? [],
	};
}

function hostPreflightPlan({
	runtime, profile, approval, binding, ref, route, tasks, preparation, targetPackage, argv, hostPreflight, verify,
}: {
	runtime: WorkflowRuntimeLike;
	profile: ReturnType<typeof loadHostProfile>;
	approval: ReturnType<typeof getSelectedApproval>;
	binding: CheckpointQualityContext['closure']['binding'];
	ref: { digest: string };
	route: { deadlineAtMs: number };
	tasks: Parameters<typeof materializeClosureTree>[0]['tasks'];
	preparation: { selectionHash: string | null };
	targetPackage: string | undefined;
	argv: readonly string[];
	hostPreflight: { timeoutMs: number; passEnv: readonly string[] };
	verify: ReturnType<typeof loadHostProfile>['verify'];
}) {
	const baseTreeSha = createRouteGitReader(runtime.rootDir, runtime.gitCli)(
		['rev-parse', '--verify', `${binding.baseCommitSha}^{tree}`],
	).toString('ascii').trim();
	if (materializeClosureTree({ baseTreeSha, tasks, rootDir: runtime.rootDir,
		gitCli: pinnedClosureGit(runtime.gitCli) }) !== binding.treeSha) return deny();
	const paths = readBoundedGitNames(runtime, binding.baseCommitSha, binding.treeSha);
	const mapped = mapCandidatePackages({
		changedPaths: paths, candidateWorkspace: approval.candidateWorkspace ?? [],
		allowedPackages: approval.allowedPackages, allowedPathPrefixes: approval.allowedPathPrefixes,
	});
	if (!paths.length || mapped.changedPaths.some(item => item.packageId === null)) return deny();
	return {
		mode: 'host' as const,
		...(preparation.selectionHash && targetPackage ? { preparationSelectionHash: preparation.selectionHash, targetPackage } : {}),
		bindingDigest: ref.digest, argv, verifyHash: sha256(verify), hydrationHash: sha256(resolveHydrationPlan(profile)),
		hostPreflightHash: sha256(hostPreflight), paths, allowedPathPrefixes: approval.allowedPathPrefixes,
		validatedPackages: mapped.validatedPackages,
		deadlineAtMs: Math.min(Date.parse(approval.expiresAt), route.deadlineAtMs),
		secretPaths: profile.policy?.secretPaths ?? [], targetTreeSha: binding.treeSha, baseCommitSha: approval.baseCommitSha,
	};
}
