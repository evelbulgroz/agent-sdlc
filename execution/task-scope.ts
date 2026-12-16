/**
 * Scopes a monorepo-wide specSummary to one DAG task.
 * Keeps the task header and touched surfaces that are this task's authored or removed paths.
 */
export interface TaskScopeTaskLike {
	readonly taskId?: string;
	readonly id?: string;
	readonly title?: string;
	readonly targetPackage?: string;
	readonly package?: string;
	readonly sliceId?: string | null;
	readonly pathPrefixes?: readonly string[];
	readonly authoredPaths?: readonly string[];
	readonly removedPaths?: readonly string[];
	readonly generatedOutputs?: readonly string[];
	readonly dependsOn?: readonly string[];
	status?: string;
}

export interface TaskScopePlanLike {
	readonly tasks?: readonly TaskScopeTaskLike[];
}

export interface TaskScopeAuthorizationLike {
	readonly allowedPackages?: readonly string[];
}

export function scopeSpecSummaryForTask({
	specSummary = '',
	task,
	siblingTestPaths = [],
}: {
	specSummary?: string;
	task?: TaskScopeTaskLike | null;
	siblingTestPaths?: readonly string[];
}): string {
	if (!task) {
		return specSummary || '';
	}
	const taskHeader = formatTaskScope(task, siblingTestPaths);
	const surfaces = scopedTouchedSurfaces(specSummary || '', task);
	return surfaces ? `${taskHeader}\n\n${surfaces}` : taskHeader;
}

function scopedTouchedSurfaces(specSummary: string, task: TaskScopeTaskLike): string {
	const allowed = new Set(
		[...(task.authoredPaths ?? []), ...(task.removedPaths ?? [])]
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0),
	);
	const kept: string[] = [];
	for (const part of specSummary.split('\n\n')) {
		if (!part.startsWith('Touched Surfaces:')) continue;
		const lines = part.split('\n');
		const header = lines[0] ?? 'Touched Surfaces:';
		const surfaces = lines.slice(1).filter((line) => {
			const trimmed = line.replace(/^[-*\s]+/, '').trim();
			return trimmed.length > 0 && allowed.has(trimmed);
		});
		if (surfaces.length > 0) kept.push([header, ...surfaces].join('\n'));
	}
	return kept.join('\n\n');
}

export function formatTaskScope(
	task: TaskScopeTaskLike,
	siblingTestPaths: readonly string[] = [],
): string {
	const mutationPaths = taskAuthoredWritePaths(task);
	const removedPaths = task.removedPaths ?? [];
	return [
		`### Current Task Scope: ${task.taskId ?? ''} (${task.title || task.targetPackage || ''})`,
		`Target Package: ${task.targetPackage ?? ''}`,
		`Authorized Mutation Path Prefixes:`,
		...mutationPaths.map((p) => `- ${p}`),
		...(removedPaths.length > 0
			? [
					'Delete before completing:',
					...removedPaths.map((entry) => `- ${entry}`),
					'Those files must be absent before you complete.',
				]
			: []),
		`Package-local files may be inspected for prior art, but do NOT modify files outside the authorized mutation path prefixes.`,
		'A class or function this task imports must not be redeclared in an authorized file. Import it instead; a copied class with the same name is a duplicate, not a reuse.',
		'A quality-gate line shift fails the task even when the package tests pass. Restore the named line range byte-for-byte. A deletion above that range needs the same number of replacement lines.',
		...(Array.isArray(siblingTestPaths) && siblingTestPaths.length > 0
			? [
					`Earlier task(s) in slice '${String(task.sliceId ?? '')}' already authored and tested: ${siblingTestPaths.join(', ')}. Their @ac / @case citations count toward slice AC coverage — only test the behavior owned by your Authorized Mutation Path Prefixes in your spec files.`,
				]
			: []),
	].join('\n');
}

export function taskReadPathPrefixes(task: TaskScopeTaskLike | null | undefined): string[] {
	const targetPackage = String(task?.targetPackage ?? '').trim().replace(/\/+$/, '');
	return targetPackage ? [targetPackage] : [...(task?.pathPrefixes ?? [])];
}

export function collectCumulativeTaskPackages(
	task: TaskScopeTaskLike | null | undefined,
	taskPlan?: TaskScopePlanLike | null,
	authorization: TaskScopeAuthorizationLike | null = null,
): string[] {
	const packages = new Set<string>();
	if (task?.targetPackage) packages.add(task.targetPackage);
	if (taskPlan?.tasks) {
		const taskMap = new Map(taskPlan.tasks.map((t) => [t.taskId ?? t.id ?? '', t]));
		const visited = new Set<string>();
		const collect = (taskId: string): void => {
			if (!taskId || visited.has(taskId)) return;
			visited.add(taskId);
			const t = taskMap.get(taskId);
			if (t) {
				const pkg = t.targetPackage ?? t.package;
				if (pkg) packages.add(pkg);
				for (const depId of t.dependsOn ?? []) collect(depId);
			}
		};
		for (const depId of task?.dependsOn ?? []) collect(depId);
	}
	if (authorization?.allowedPackages) {
		for (const pkg of authorization.allowedPackages) packages.add(pkg);
	}
	return Array.from(packages).sort();
}

export function taskMutationAllowlist(task: TaskScopeTaskLike): readonly string[] {
	return [...new Set([...taskAuthoredWritePaths(task), ...(task.removedPaths ?? [])])];
}

export function taskAuthoredWritePaths(task: TaskScopeTaskLike): readonly string[] {
	const basePaths =
		task.authoredPaths && task.authoredPaths.length > 0
			? task.authoredPaths
			: (task.pathPrefixes ?? []);
	if (task.generatedOutputs && task.generatedOutputs.length > 0) {
		return [...new Set([...basePaths, ...task.generatedOutputs])];
	}
	return basePaths;
}
