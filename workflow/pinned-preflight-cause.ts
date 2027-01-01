import type { RuntimeStore } from '../persistence/runtime-store.ts';

export const PREFLIGHT_UNUSABLE_KIND = 'pinned-preflight-unusable';

/** Persists why a preflight command produced no usable evidence; the outcome itself stays FAIL. */
export function recordUnusable(store: Pick<RuntimeStore, 'recordDiagnostic'>, runId: string, operationId: string, error: unknown): void {
	const cause = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 400) || 'unknown';
	try {
		store.recordDiagnostic({ runId, taskId: 'preflight', kind: PREFLIGHT_UNUSABLE_KIND, causalId: `${operationId}-cause`,
			payload: { code: 'PINNED_PREFLIGHT_UNUSABLE', cause, operationId } });
	} catch (recordingError) {
		// The preflight outcome is still recorded as FAIL; losing the diagnostic must not change it.
		void recordingError;
	}
}
