import { z } from 'zod';
import { sha256 } from './contracts/primitives.ts';
import { Hash, RelPath, UniqueStrings } from './contracts/quality-primitives.ts';
import { SdlcError } from './errors.ts';

const TaskId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const TaskScope = {
	taskId: TaskId,
	authoredPaths: UniqueStrings(RelPath),
	removedPaths: UniqueStrings(RelPath),
	generatedOutputs: UniqueStrings(RelPath),
};
const PlanningBindings = {
	baseCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	approvedSpecHash: Hash,
	taskManifestHash: Hash,
	obligationsHash: Hash,
	expectedTaskPlanHash: Hash,
	expectedBaseBriefHash: Hash,
	allowedPackages: UniqueStrings(z.string().min(1)).refine((entries) => entries.length > 0),
	allowedPathPrefixes: UniqueStrings(RelPath).refine((entries) => entries.length > 0),
};

export const PilotPlanningManifestSchema = z.discriminatedUnion('schemaVersion', [
	z.strictObject({ schemaVersion: z.literal('1.0.0'), ...PlanningBindings, ...TaskScope }),
	z.strictObject({
		schemaVersion: z.literal('2.0.0'),
		...PlanningBindings,
		tasks: z.array(z.strictObject({ ...TaskScope, dependsOn: UniqueStrings(TaskId) })).min(2).max(64),
	}),
]).superRefine((manifest, ctx) => {
	if (manifest.schemaVersion !== '2.0.0') return;
	const earlier = new Set<string>();
	for (const [index, task] of manifest.tasks.entries()) {
		if (earlier.has(task.taskId)) {
			ctx.addIssue({ code: 'custom', path: ['tasks', index, 'taskId'], message: 'duplicate task ID' });
		}
		if (task.dependsOn.some((id) => !earlier.has(id) || id === task.taskId)) {
			ctx.addIssue({ code: 'custom', path: ['tasks', index, 'dependsOn'], message: 'each dependency must be an earlier task' });
		}
		earlier.add(task.taskId);
	}
});

export type PilotPlanningManifest = z.infer<typeof PilotPlanningManifestSchema>;

/** Validates the offline planning bindings, not a live dispatch authorization. */
export function validatePilotPlanningManifest(input: unknown): PilotPlanningManifest {
	const result = PilotPlanningManifestSchema.safeParse(input);
	if (!result.success) {
		const issue = result.error.issues[0];
		throw new SdlcError('INVALID_CONTRACT', `Invalid pilot planning manifest: ${issue?.path.join('.') || '<root>'}: ${issue?.message}`);
	}
	return result.data;
}

export function hashPilotPlanningManifest(input: unknown): string {
	return sha256(validatePilotPlanningManifest(input));
}
