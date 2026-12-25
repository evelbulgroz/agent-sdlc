import type { ImplementationRunBinding, PriorImplementationRunOperation } from '@evelbulgroz/model-usage-govenor';
import type { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeEvent, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';

type Store = Pick<RuntimeStore, 'transaction' | 'getRun' | 'listEvents'> & {
	appendEvent(event: Readonly<RuntimeEvent>): unknown;
};
type Source = 'specifier' | 'spec-critic' | 'plan-critic';
const states = { specifier: 'SPEC_DRAFTING', 'spec-critic': 'REVIEWING_SPEC', 'plan-critic': 'REVIEWING_PLAN' } as const;
const KIND = 'prefreeze-non-implementation';

function currentPhaseAllows(snapshot: Readonly<RuntimeState>, source: Source): boolean {
	if (source !== 'spec-critic') return snapshot.state === states[source];
	return !snapshot.approvedSpecHash && snapshot.completeness.complete && !snapshot.specCriticRepairPending &&
		(snapshot.state === 'SPEC_DRAFTING' || snapshot.state === 'REVIEWING_SPEC');
}

export function prefreezeDispatchEvidence(
	store: Store, snapshot: Readonly<RuntimeState>, source: Source,
) {
	if (!snapshot.repairAccountingVersion) return undefined;
	return (operationId: string, profile: string): void => store.transaction(() => {
		const { runId } = snapshot;
		const current = store.getRun(runId);
		if (current.runtimeRevision !== snapshot.runtimeRevision || !currentPhaseAllows(current, source) ||
			current.taskPlanFrozen || !current.repairAccountingVersion || !operationId || !profile) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pre-freeze dispatch is not current');
		}
		const payload = { kind: KIND, operationId, source, profile, consumer: 'agent-sdlc' };
		const causalId = `prefreeze:${operationId}`;
		const existing = store.listEvents(runId).filter(event => event.eventType === 'MODEL_OPERATION_REQUESTED' && event.causalId === causalId);
		if (existing.length) {
			if (existing.length === 1 && existing[0].inputHash === sha256(payload) &&
				sha256(existing[0].payload) === existing[0].inputHash) return;
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Pre-freeze operation identity was reused');
		}
		store.appendEvent(createEvent({
			eventType: 'MODEL_OPERATION_REQUESTED', runId, runtimeRevision: current.runtimeRevision, causalId,
			input: payload, payload,
		}));
	});
}

export function authorizePriorImplementationOperations(
	store: Pick<Store, 'transaction' | 'getRun' | 'listEvents'>,
	binding: Readonly<ImplementationRunBinding>, operations: readonly Readonly<PriorImplementationRunOperation>[],
): boolean {
	return store.transaction(() => {
		const { runId } = binding;
		const state = store.getRun(runId);
		if (!state.repairAccountingVersion || !state.taskPlanFrozen || state.taskPlanHash !== binding.planDigest ||
			state.state !== 'PREPARING_WORKSPACE') return false;
		const events = store.listEvents(runId);
		const freezes = events.filter(event => event.eventType === 'PLAN_FROZEN');
		if (freezes.length !== 1 || freezes[0].runtimeRevision !== state.runtimeRevision) return false;
		const evidence = new Map<string, Readonly<RuntimeEvent>[]>();
		for (const event of events) {
			if (event.eventType !== 'MODEL_OPERATION_REQUESTED' || event.payload?.kind !== KIND ||
				event.runtimeRevision >= freezes[0].runtimeRevision || event.inputHash !== sha256(event.payload)) continue;
			const { operationId, source } = event.payload;
			if (typeof operationId !== 'string' || typeof source !== 'string' || !Object.hasOwn(states, source) ||
				event.causalId !== `prefreeze:${operationId}`) continue;
			const matches = evidence.get(operationId) ?? [];
			matches.push(event);
			evidence.set(operationId, matches);
		}
		return operations.every(operation => {
			const matches = evidence.get(operation.operationId);
			return matches?.length === 1 && operation.consumer === binding.consumer &&
				binding.criticProfiles.includes(operation.profile) && matches[0].payload?.consumer === operation.consumer &&
				matches[0].payload?.profile === operation.profile;
		});
	});
}
