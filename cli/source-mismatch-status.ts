import { formatSourceMismatch, SourceMismatchDiagnosticSchema } from '../policy/source-mismatch-diagnostic.ts';

function summary(metadata: unknown): string | null {
	if (!metadata || typeof metadata !== 'object' || !('sourceMismatch' in metadata)) return null;
	const diagnostic = SourceMismatchDiagnosticSchema.safeParse(metadata.sourceMismatch);
	return diagnostic.success ? formatSourceMismatch(diagnostic.data) : null;
}

export function sourceMismatchStatus(result: Record<string, unknown>): string[] {
	const lines: string[] = [];
	if (Array.isArray(result.tasks)) {
		for (const task of result.tasks) {
			if (!task || typeof task !== 'object') continue;
			const metadata = 'failureMetadata' in task ? task.failureMetadata : null;
			if (metadata && typeof metadata === 'object' && 'taskId' in metadata &&
				'id' in task && metadata.taskId !== task.id) continue;
			const text = summary(metadata);
			if (text) lines.push(text);
		}
	}
	if (!lines.length) {
		for (const entry of [result.lastError, result.error]) {
			if (!entry || typeof entry !== 'object' || !('metadata' in entry)) continue;
			const text = summary(entry.metadata);
			if (text) { lines.push(text); break; }
		}
	}
	return [...new Set(lines)];
}
