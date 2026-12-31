import { assertImplementationApprovalWithinCapability, resolveImplementationRouteCapability } from '../host/implementation-route-capability.ts';
import { validateAuthorizationScope } from './authorization.ts';
import { sha256, type RunAuthorizationRecord, type RuntimeState, validateRunAuthorization } from './contracts.ts';
import { SdlcError } from './errors.ts';

type PinnedApproval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;
export type SelectedAuthorizationState = Pick<RuntimeState,
	'runId' | 'runtimeRevision' | 'approvedSpecHash' | 'taskManifestHash' | 'implementationSelectionHash'>;

export function resolvePinnedAuthorization(
	rootDir: string, state: Readonly<SelectedAuthorizationState>, routeId: string,
) {
	const capability = resolveImplementationRouteCapability(rootDir, routeId);
	const selection = { schemaVersion: '1.0.0', routeId, capabilityDigest: sha256(capability), taskManifestHash: state.taskManifestHash };
	if (!state.approvedSpecHash || !state.taskManifestHash || sha256(selection) !== state.implementationSelectionHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Authorization does not match the initialized route and manifest', {
			reason: 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED', routeId,
		});
	}
	return {
		capability,
		card: {
			routeId, transport: capability.transport, profile: capability.profile,
			credentialMode: capability.credential.mode, maxCostCeilingMicrousd: capability.maxCostCeilingMicrousd,
			dataScope: capability.dataScope, taskManifestHash: selection.taskManifestHash,
			selectionHash: state.implementationSelectionHash,
			...(capability.hostPreflight ? { hostPreflight: {
				timeoutMs: capability.hostPreflight.timeoutMs, passEnv: [...capability.hostPreflight.passEnv],
			} } : {}),
		},
	};
}

export type ImplementationAuthorizationCard = ReturnType<typeof resolvePinnedAuthorization>['card'];

export function validatePinnedAuthorization(
	input: unknown, rootDir: string, state: Readonly<SelectedAuthorizationState>, baseCommitSha: string, now: Date,
): Readonly<PinnedApproval> {
	const approval = validateRunAuthorization(input);
	if (approval.schemaVersion !== '2.0.0' || approval.implementationRouteId === null) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'The authorization envelope must retain the selected implementation pin');
	}
	const { capability } = resolvePinnedAuthorization(rootDir, state, approval.implementationRouteId);
	assertImplementationApprovalWithinCapability(approval, capability);
	if (!approval.qualityPlan || !approval.allowedOperations.editIsolatedWorktree ||
		!approval.allowedOperations.createDetachedWorktree || !approval.allowedOperations.runAllowlistedCommands) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned implementation requires a quality plan and isolated edit and check authority');
	}
	validateAuthorizationScope(approval, {
		rootDir, now, currentRunId: state.runId, currentBaseCommitSha: baseCommitSha,
		currentSpecHash: state.approvedSpecHash ?? undefined, currentTaskManifestHash: state.taskManifestHash,
	});
	return approval;
}
