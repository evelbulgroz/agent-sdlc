import { hashTaskPlanProjection, projectTaskPlan } from '../policy/contracts.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { validatePilotPlanningManifest } from '../policy/pilot-planning-manifest.ts';
import { parseAcceptanceCriterion } from '../workflow/acceptance-criteria.ts';
import { approvedInputHash, type parseSpecification } from '../workflow/specification.ts';

type Plan = ReturnType<typeof projectTaskPlan>;

function taskScope(task: Pick<Plan['tasks'][number], 'taskId' | 'authoredPaths' | 'removedPaths' | 'generatedOutputs'>) {
	return {
		taskId: task.taskId,
		authoredPaths: task.authoredPaths ?? [],
		removedPaths: task.removedPaths ?? [],
		generatedOutputs: task.generatedOutputs ?? [],
	};
}

function taskBrief(
	draft: ReturnType<typeof parseSpecification>, plan: Plan, task: Plan['tasks'][number],
) {
	const obligations = plan.evidenceObligations.filter((entry) => entry.owner.id === task.taskId);
	if (obligations.length === 0) {
		throw new SdlcError('TASK_PLAN_INVALID', `Pilot task '${task.taskId}' needs case-level evidence`);
	}
	const criterionIds = new Set(obligations.map((entry) => entry.criterionId));
	const bindings = new Set(obligations.map((entry) => entry.adapterBindingHash));
	return {
		...taskScope(task),
		taskTitle: task.title,
		acceptanceCriteria: draft.acceptanceCriteria.filter((text, index) => {
			const parsed = parseAcceptanceCriterion(text, index);
			return parsed.ok && criterionIds.has(parsed.id);
		}),
		verificationCommand: task.verificationCommand ?? null,
		evidenceChecks: plan.adapterBindings.filter((binding) => bindings.has(sha256(binding))).map((binding) => ({
			adapterBindingHash: sha256(binding),
			profileIds: binding.profiles.map((profile) => profile.profileId),
			reportFormat: binding.kind === 'command' ? binding.reportFormat : null,
		})),
		evidenceObligations: obligations,
	};
}

export function buildPilotBaseBrief(
	draft: ReturnType<typeof parseSpecification>,
	input: unknown,
	obligationsHash: string,
) {
	const plan = projectTaskPlan(input);
	const manifestHash = plan.taskManifestHash;
	if (!manifestHash) {
		throw new SdlcError('TASK_PLAN_INVALID', 'Pilot needs an explicit task manifest with a checkpoint quality plan');
	}
	if (plan.evidenceObligations.some((entry) => entry.owner.kind !== 'task' || !entry.caseId)) {
		throw new SdlcError('TASK_PLAN_INVALID', 'Pilot needs case-level evidence owned by its tasks');
	}
	const common = {
		baseCommitSha: plan.baseCommitSha,
		approvedSpecHash: approvedInputHash(draft, manifestHash),
		taskManifestHash: manifestHash,
		taskPlanHash: hashTaskPlanProjection(plan, { pilotComparison: true }),
		obligationsHash,
		goal: draft.goal,
		nonGoals: draft.nonGoals,
		invariantsAndConstraints: draft.invariantsAndConstraints,
		publicContractImpact: draft.publicContractImpact,
		failureDefenses: draft.failureDefenses,
		verificationPlan: draft.verificationPlan,
	};
	const tasks = new Map(plan.tasks.map((task) => [task.taskId, task]));
	const ordered = plan.integrationOrder.map((id) => {
		const task = tasks.get(id);
		if (!task) throw new SdlcError('TASK_PLAN_INVALID', `Pilot task '${id}' is missing`);
		return { ...taskBrief(draft, plan, task), dependsOn: task.dependsOn };
	});
	const [first] = ordered;
	if (ordered.length === 1 && first) {
		const { dependsOn: _dependsOn, ...task } = first;
		return { schemaVersion: '1.0.0' as const, ...common, ...task };
	}
	return { schemaVersion: '2.0.0' as const, ...common, tasks: ordered };
}

export function bindPilotBaseBrief(
	brief: ReturnType<typeof buildPilotBaseBrief>,
	scope: { allowedPackages: readonly string[]; allowedPathPrefixes: readonly string[] },
) {
	const bindings = {
		baseCommitSha: brief.baseCommitSha,
		approvedSpecHash: brief.approvedSpecHash,
		taskManifestHash: brief.taskManifestHash,
		obligationsHash: brief.obligationsHash,
		expectedTaskPlanHash: brief.taskPlanHash,
		expectedBaseBriefHash: sha256(brief),
		allowedPackages: scope.allowedPackages,
		allowedPathPrefixes: scope.allowedPathPrefixes,
	};
	return validatePilotPlanningManifest(brief.schemaVersion === '1.0.0'
		? { schemaVersion: brief.schemaVersion, ...bindings, ...taskScope(brief) }
		: {
			schemaVersion: brief.schemaVersion, ...bindings,
			tasks: brief.tasks.map((task) => ({ ...taskScope(task), dependsOn: task.dependsOn })),
		});
}
