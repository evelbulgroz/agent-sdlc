import { z } from 'zod';
import { sha256, type RunAuthorizationRecord, type RuntimeEvent, type RuntimeState } from './contracts.ts';
import { ImplementationRouteIdSchema } from './contracts/implementation-declaration.ts';
import { HASH_PATTERN } from './contracts/primitives.ts';
import { SdlcError } from './errors.ts';

export const ImplementationSelectionInputSchema = z.strictObject({
	routeId: ImplementationRouteIdSchema,
	capabilityDigest: z.string().regex(HASH_PATTERN),
});
export type ImplementationSelectionInput = z.infer<typeof ImplementationSelectionInputSchema>;
const selectionSchema = ImplementationSelectionInputSchema.extend({
	schemaVersion: z.literal('1.0.0'),
	taskManifestHash: z.string().regex(HASH_PATTERN),
}).readonly();
export type ImplementationSelection = z.infer<typeof selectionSchema>;

export function assertOrdinaryAuthorizationAllowed(state: Readonly<RuntimeState>): void {
	if (state.implementationSelectionHash) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned implementation authorization is not enabled', {
			reason: 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED',
		});
	}
}

export function assertImplementationSelectionUnchanged(current: Readonly<RuntimeState>, next: Readonly<RuntimeState>): void {
	if (next.implementationSelectionHash !== current.implementationSelectionHash ||
		(current.implementationSelectionHash && (next.taskManifestHash !== current.taskManifestHash ||
			next.taskManifestArtifact !== current.taskManifestArtifact))) {
		throw new SdlcError('INVALID_TRANSITION', 'The implementation selection and its manifest cannot change during a run');
	}
}

export function readImplementationSelection(
	state: Readonly<RuntimeState>, events: readonly Readonly<RuntimeEvent>[],
): Readonly<ImplementationSelection> | null {
	const initialization = events.filter(event => event.eventType === 'RUN_INITIALIZED');
	if (state.implementationSelectionHash === undefined &&
		!initialization.some(event => Object.hasOwn(event.payload, 'implementationSelection'))) return null;
	const [event] = initialization;
	const selection = selectionSchema.safeParse(event?.payload.implementationSelection);
	if (initialization.length !== 1 || !event || !selection.success ||
		event.runtimeRevision !== 0 || event.runId !== state.runId || !event.stateHash ||
		(state.runtimeRevision === 0 && event.stateHash !== sha256(state)) ||
		event.payload.goalArtifact !== state.goalArtifact ||
		event.inputHash !== sha256({ goalArtifact: state.goalArtifact, implementationSelectionHash: state.implementationSelectionHash }) ||
		sha256(selection.data) !== state.implementationSelectionHash || selection.data.taskManifestHash !== state.taskManifestHash) {
		throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Run initialization does not match the saved implementation selection');
	}
	return selection.data;
}

export function assertAuthorizationMatchesImplementationSelection(
	authorization: Readonly<RunAuthorizationRecord> | null, selection: Readonly<ImplementationSelection> | null,
): void {
	if (!selection) return;
	if (authorization?.schemaVersion !== '2.0.0' || authorization.implementationRouteId !== selection.routeId ||
		authorization.taskManifestHash !== selection.taskManifestHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Authorization cannot remove or change the initialized implementation selection', {
			reason: 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED', routeId: selection.routeId,
		});
	}
}
