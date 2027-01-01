import type { RuntimeStore } from '../persistence/runtime-store.ts';
import type { RuntimeState } from '../policy/contracts.ts';

const KIND_BY_STATE: Record<string, string> = {
	REVIEWING_QA: 'pinned-slice-qa-critic-unavailable',
	VERIFYING_PREFLIGHT: 'pinned-preflight-unusable',
};

export function readStalledCause(store: RuntimeStore, state: Readonly<RuntimeState>) {
	const kind = KIND_BY_STATE[state.state];
	if (!kind) return null;
	const latest = store.listDiagnostics(state.runId, kind).at(-1)?.payload as Record<string, unknown> | undefined;
	return latest && typeof latest.code === 'string' && typeof latest.cause === 'string' && latest.cause
		? { code: latest.code, cause: latest.cause, ...(typeof latest.operationId === 'string' ? { operationId: latest.operationId } : {}) } : null;
}

export function diagnosticsOf(store: RuntimeStore, state: Readonly<RuntimeState>) {
	return {
		falseEconomyDiagnostics: store.listDiagnostics(state.runId, 'FALSE_ECONOMY_DETECTED').map(d => d.payload),
		stalledCause: readStalledCause(store, state),
	};
}
