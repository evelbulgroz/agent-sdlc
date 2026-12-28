import type { TaskManifest } from '../policy/contracts.ts';
import { unsupportedTaskMutations } from '../workflow/qualify-frozen-route.ts';

export interface PinnedPlanFinding {
	code: 'PIN_REQUIRES_APPROVED_MANIFEST' | 'PIN_REQUIRES_SINGLE_TASK' | 'UNSUPPORTED_TASK_MUTATION';
	taskId: string | null;
	message: string;
}

/** Plan defects the pinned route would deny later, found from the task manifest alone. */
export function pinnedPlanReadiness(
	routeId: string, manifest: Readonly<TaskManifest> | null,
): { routeId: string; findings: PinnedPlanFinding[] } {
	const findings: PinnedPlanFinding[] = [];
	if (manifest?.schemaVersion !== '2.0.0') {
		findings.push({
			code: 'PIN_REQUIRES_APPROVED_MANIFEST', taskId: null,
			message: manifest ? 'The pinned route requires a 2.0.0 task manifest' : 'The pinned route requires a 2.0.0 task manifest passed with --task-plan-file',
		});
	}
	const tasks = manifest?.tasks ?? [];
	if (manifest && tasks.length !== 1) {
		findings.push({
			code: 'PIN_REQUIRES_SINGLE_TASK', taskId: null,
			message: `The pinned route delivers a plan with one task in one vertical slice; this plan has ${tasks.length} tasks`,
		});
	}
	for (const task of tasks) {
		const fields = unsupportedTaskMutations(task);
		if (fields.length > 0) {
			findings.push({
				code: 'UNSUPPORTED_TASK_MUTATION', taskId: task.taskId,
				message: `Task ${task.taskId} sets fields the pinned route does not support: ${fields.join(', ')}`,
			});
		}
	}
	return { routeId, findings };
}

export function pinnedFindingLines(pinnedRoute: {
	routeId: string; findings: readonly { code: string; taskId?: string | null; message: string }[];
} | null | undefined): string[] {
	if (!pinnedRoute) return [];
	return [
		`pinnedRoute: ${pinnedRoute.routeId} findings=${pinnedRoute.findings.length}`,
		...pinnedRoute.findings.map((finding) => `  - ${finding.code}: ${finding.message}`),
	];
}
