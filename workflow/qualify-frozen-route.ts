import type { createImplementationGovernor, ImplementationRunBinding } from '@evelbulgroz/model-usage-govenor';
import { assertImplementationApprovalWithinCapability } from '../host/implementation-route-capability.ts';
import type { ImplementationRouteCapability } from '../host/implementation-route-schema.ts';
import {
	assertTaskPlanHash, sha256, validateTaskManifest, type DagTask, type RunAuthorizationRecord, type TaskManifest, type TaskPlan,
} from '../policy/contracts.ts';
import { implementationEditsMatch } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';
import type { FrozenRouteCheck } from './frozen-route-checks.ts';
import type { GitCliFn } from './git-manager.ts';
import { createRouteBaseTree } from './route-base-tree.ts';

type PinnedApproval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;
type Assessment = ReturnType<typeof createImplementationGovernor>['assessImplementationRoute'];
type BaseTree = ReturnType<typeof createRouteBaseTree>;
type QualifiedPlan = {
	binding: ImplementationRunBinding;
	segmentFloor: null | {
		firstAttempts: number;
		nominalReservationsMicrousd: number;
		additionalSegmentSlots: number;
		nominalHeadroomMicrousd: number;
	};
};

function sameArgv(left: readonly string[] | undefined, right: readonly string[]): boolean {
	return left?.length === right.length && left.every((arg, index) => arg === right[index]);
}

function deny(reason: string, detail: Record<string, unknown> = {}): never {
	throw new SdlcError('TASK_PLAN_INVALID', `Frozen implementation route is ineligible: ${reason}`, { reason, ...detail });
}

function parents(file: string): string[] {
	const parts = file.split('/');
	return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
}

function contained(file: string, prefixes: readonly string[]): boolean {
	return prefixes.some(prefix => {
		const clean = prefix.replace(/\/+$/u, '');
		return clean === '.' || (clean.length > 0 && (file === clean || file.startsWith(`${clean}/`)));
	});
}

function verifiedCheck(
	task: Readonly<DagTask>, approved: ReadonlyMap<string, number>, configured: ReadonlyMap<string, FrozenRouteCheck>,
): void {
	let coversVerification = false;
	for (const checkId of task.implementation?.checkIds ?? []) {
		const check = configured.get(checkId);
		const limit = approved.get(checkId);
		if (!check || limit === undefined || !positiveSafe(check.maxOutputBytes) || check.maxOutputBytes > limit ||
			check.argv.length === 0 || check.argv.some(arg => typeof arg !== 'string' || arg.length === 0)) {
			deny('CHECK_NOT_APPROVED', { taskId: task.taskId, checkId });
		}
		if (sameArgv(task.verificationCommand, check.argv)) coversVerification = true;
	}
	if (!coversVerification) deny('TASK_VERIFICATION_NOT_DECLARED', { taskId: task.taskId });
}

/** Names the task fields the pinned route cannot deliver; empty when the task is supported. */
export function unsupportedTaskMutations(task: {
	readonly retirement?: unknown; readonly removedPaths?: readonly unknown[] | null;
	readonly generatedOutputs?: readonly unknown[] | null; readonly generatorCommand?: unknown;
	readonly dependencyMutations?: readonly unknown[] | null;
}): string[] {
	const fields: string[] = [];
	if (task.retirement) fields.push('retirement');
	if (task.removedPaths?.length) fields.push('removedPaths');
	if (task.generatedOutputs?.length) fields.push('generatedOutputs');
	if (task.generatorCommand) fields.push('generatorCommand');
	if (task.dependencyMutations?.length) fields.push('dependencyMutations');
	return fields;
}

function checkEdits(
	tasks: readonly Readonly<DagTask>[], approval: Readonly<PinnedApproval>, supportedEdits: readonly string[],
	configuredChecks: ReadonlyMap<string, FrozenRouteCheck>, readBase: BaseTree,
): void {
	const edits = new Set(tasks.flatMap(task => task.implementation?.edits.map(edit => edit.path) ?? []));
	const readable = new Set(approval.implementationDataScope.readablePaths);
	const approvedChecks = new Map(approval.implementationDataScope.checks.map(entry => [entry.checkId, entry.maxOutputBytes]));
	const ancestorsByTask = new Map<string, Set<string>>();
	const lastWriter = new Map<string, string>();
	for (const task of tasks) {
		const taskId = task.taskId;
		const declaration = task.implementation;
		if (!declaration || !implementationEditsMatch(declaration, task.authoredPaths)) deny('EDIT_DECLARATION_REQUIRED', { taskId });
		if (!approval.allowedPackages.includes(task.targetPackage)) deny('TASK_PACKAGE_NOT_APPROVED', { taskId });
		if (unsupportedTaskMutations(task).length > 0) deny('UNSUPPORTED_TASK_MUTATION', { taskId });
		verifiedCheck(task, approvedChecks, configuredChecks);

		const ancestors = new Set<string>();
		for (const dependency of task.dependsOn) {
			const previous = ancestorsByTask.get(dependency);
			if (!previous) deny('DEPENDENCY_NOT_ORDERED', { taskId, dependency });
			ancestors.add(dependency);
			for (const ancestor of previous) ancestors.add(ancestor);
		}
		ancestorsByTask.set(taskId, ancestors);
		for (const edit of declaration.edits) {
			const path = edit.path;
			const detail = { taskId, path };
			if (!supportedEdits.includes(edit.mode)) deny('EDIT_MODE_NOT_SUPPORTED', detail);
			if (!readable.has(path) || !contained(path, approval.allowedPathPrefixes) || !contained(path, task.pathPrefixes)) {
				deny('EDIT_OUTSIDE_APPROVED_SCOPE', detail);
			}
			for (const parent of parents(path)) {
				if (edits.has(parent)) deny('EDIT_PATH_COLLISION', { ...detail, parent });
				const entry = readBase(parent);
				if (entry !== 'directory' && entry !== 'absent') deny('UNSUPPORTED_EDIT_PARENT', { ...detail, parent, entry });
			}
			const writer = lastWriter.get(path);
			if (writer && !ancestors.has(writer)) deny('UNORDERED_EDIT_PRODUCERS', { ...detail, conflictingTaskId: writer });
			const entry = writer ? 'text' : readBase(path);
			if (edit.mode === 'create-text' && entry !== 'absent') deny('CREATE_TARGET_ALREADY_EXISTS', { ...detail, entry });
			if (edit.mode === 'replace-text' && entry !== 'text') deny('REPLACE_TARGET_NOT_SUPPORTED_TEXT', { ...detail, entry });
			lastWriter.set(path, taskId);
		}
	}
}

function checkObligations(plan: Extract<TaskPlan, { schemaVersion: '2.0.0' }>): void {
	const owners = new Map<string, Set<string>>();
	for (const task of plan.tasks) {
		const taskPaths = new Set(task.implementation?.edits.map(edit => edit.path));
		owners.set(`task:${task.taskId}`, taskPaths);
		const key = `slice:${task.sliceId}`;
		const slicePaths = owners.get(key) ?? new Set<string>();
		for (const path of taskPaths) slicePaths.add(path);
		owners.set(key, slicePaths);
	}
	for (const obligation of plan.evidenceObligations) {
		const paths = owners.get(`${obligation.owner.kind}:${obligation.owner.id}`);
		for (const path of [...obligation.implementationPaths, ...obligation.testCases.map(test => test.file)]) {
			if (!paths?.has(path)) deny('OBLIGATION_EDIT_NOT_DECLARED', {
				ownerId: obligation.owner.id, obligationId: obligation.obligationId, path,
			});
		}
	}
}

const positiveSafe = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

function segmentFloor(
	assessment: ReturnType<Assessment>, firstAttempts: number, ceiling: number,
): QualifiedPlan['segmentFloor'] {
	if (assessment.transport === 'api-call') return null;
	const limits = assessment.limits;
	if (!limits || ![
		limits.runMaxSegments, limits.runMaxCostMicrousd, limits.reservationMicrousd,
		limits.maxDurationMs, limits.runMaxDurationMs, limits.maxBridgeCalls,
	].every(positiveSafe)) deny('SEGMENT_LIMITS_UNKNOWN');
	if (firstAttempts > limits.runMaxSegments) deny('PLAN_EXCEEDS_SEGMENT_LIMIT', { firstAttempts, limit: limits.runMaxSegments });
	const maxCost = Math.min(ceiling, limits.runMaxCostMicrousd);
	if (limits.reservationMicrousd > maxCost) deny('FIRST_SEGMENT_RESERVATION_EXCEEDS_CEILING');
	const nominalReservationsMicrousd = firstAttempts * limits.reservationMicrousd;
	if (!positiveSafe(nominalReservationsMicrousd)) deny('SEGMENT_RESERVATION_TOTAL_UNREPRESENTABLE');
	return {
		firstAttempts, nominalReservationsMicrousd,
		additionalSegmentSlots: limits.runMaxSegments - firstAttempts,
		nominalHeadroomMicrousd: Math.max(0, maxCost - nominalReservationsMicrousd),
	};
}

export function qualifyFrozenImplementationRoute({
	rootDir, gitCli, approval, capability, manifest, plan, planDigest, configuredChecks, assess, criticProfiles, now,
}: {
	rootDir: string; gitCli?: GitCliFn;
	approval: Readonly<PinnedApproval>; capability: Readonly<ImplementationRouteCapability>;
	manifest: Readonly<TaskManifest>; plan: Readonly<TaskPlan>; planDigest: string;
	configuredChecks: ReadonlyMap<string, FrozenRouteCheck>;
	assess: Assessment; criticProfiles: readonly string[]; now: Date;
}): QualifiedPlan {
	if (plan.schemaVersion !== '2.0.0' || plan.runId !== approval.runId || plan.baseCommitSha !== approval.baseCommitSha ||
		!plan.taskManifestHash || plan.taskManifestHash !== approval.taskManifestHash) deny('PIN_REQUIRES_APPROVED_MANIFEST');
	assertTaskPlanHash(plan, planDigest);
	const approvedManifest = validateTaskManifest(manifest);
	if (approvedManifest.schemaVersion !== '2.0.0' || sha256(approvedManifest) !== plan.taskManifestHash ||
		approvedManifest.tasks.length !== plan.tasks.length) deny('PIN_REQUIRES_APPROVED_MANIFEST');
	const manifestTasks = new Map(approvedManifest.tasks.map(task => [task.taskId, task]));
	for (const task of plan.tasks) {
		const approved = manifestTasks.get(task.taskId);
		if (!approved || !task.implementation || sha256(task.implementation) !== sha256(approved.implementation)) {
			deny('FROZEN_EDIT_DECLARATION_CHANGED', { taskId: task.taskId });
		}
		if (task.targetPackage !== approved.targetPackage || !sameArgv(task.verificationCommand, approved.verificationCommand)) {
			deny('FROZEN_TASK_SCOPE_CHANGED', { taskId: task.taskId });
		}
		if (unsupportedTaskMutations(approved).length > 0) deny('UNSUPPORTED_TASK_MUTATION', { taskId: task.taskId });
	}
	assertImplementationApprovalWithinCapability(approval, capability);
	if (criticProfiles.includes(capability.profile) || new Set(criticProfiles).size !== criticProfiles.length) {
		deny('IMPLEMENTATION_AND_REVIEWER_PROFILES_MUST_DIFFER');
	}
	const route = { consumer: 'agent-sdlc', routeId: capability.routeId, profile: capability.profile };
	const assessment = assess({ ...route, runId: approval.runId });
	if (!assessment.eligible || assessment.transport !== capability.transport ||
		assessment.runtimeDigest !== capability.runtimeDigest || assessment.capabilities?.verification !== 'engine-check-id') {
		deny('GOVERNOR_ROUTE_NOT_ELIGIBLE', { routeId: route.routeId, governorReason: assessment.reason });
	}
	const deadlineAtMs = Math.min(Date.parse(approval.expiresAt), assessment.existingRunDeadlineAtMs ?? Infinity);
	if (!positiveSafe(deadlineAtMs) || !Number.isFinite(now.getTime()) || deadlineAtMs <= now.getTime()) {
		throw new SdlcError('AUTHORIZATION_EXPIRED', 'Frozen route has no live registration deadline');
	}
	const capacity = segmentFloor(assessment, plan.tasks.length, approval.implementationCostCeilingMicrousd);
	const tasks = new Map(plan.tasks.map(task => [task.taskId, task]));
	const ordered = plan.integrationOrder.map(taskId => tasks.get(taskId) ?? deny('TASK_NOT_IN_FROZEN_PLAN', { taskId }));
	const readBase = createRouteBaseTree(rootDir, approval.baseCommitSha, gitCli);
	checkEdits(ordered, approval, assessment.capabilities.edits, configuredChecks, readBase);
	checkObligations(plan);
	return {
		binding: {
			...route, runId: approval.runId, schemaVersion: '1.0.0', transport: assessment.transport,
			approvalDigest: sha256(approval), baseCommitSha: approval.baseCommitSha, planDigest,
			policyDigest: assessment.policyDigest, runtimeDigest: assessment.runtimeDigest,
			dataScopeDigest: sha256(approval.implementationDataScope), criticProfiles: [...criticProfiles],
			deadlineAtMs, credentialMode: approval.implementationCredentialMode,
			costCeilingMicrousd: approval.implementationCostCeilingMicrousd,
		},
		segmentFloor: capacity,
	};
}
