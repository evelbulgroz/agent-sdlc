import { GIT_SHA } from '../policy/contracts/primitives.ts';
import { sha256, type RunAuthorizationRecord, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { assertOrdinaryAuthorizationAllowed, readImplementationSelection } from '../policy/implementation-selection.ts';
import { resolvePinnedAuthorization, validatePinnedAuthorization } from '../policy/pinned-authorization.ts';
import { getAndValidateAuthorization, type WorkflowRuntimeLike } from './node-helpers.ts';

type AuthorizationRuntime = Pick<WorkflowRuntimeLike, 'artifactStore' | 'runtimeStore' | 'rootDir'>;

export function readPinnedAuthorizationCard(
	runtime: Pick<WorkflowRuntimeLike, 'rootDir' | 'runtimeStore' | 'frozenRouteWorkspace'>,
	snapshot: Readonly<RuntimeState>, baseCommitSha: string,
) {
	if (!snapshot.implementationSelectionHash) return undefined;
	if (!runtime.frozenRouteWorkspace) assertOrdinaryAuthorizationAllowed(snapshot);
	const selection = readImplementationSelection(snapshot, runtime.runtimeStore.listEvents(snapshot.runId));
	if (!selection || !GIT_SHA.test(baseCommitSha) || /^0+$/u.test(baseCommitSha)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned authorization requires a selected route and a real base commit');
	}
	return resolvePinnedAuthorization(runtime.rootDir, snapshot, selection.routeId).card;
}

export function readPinnedAuthorizationEvidence(
	runtime: AuthorizationRuntime, snapshot: Readonly<RuntimeState>, approval: Readonly<RunAuthorizationRecord>,
) {
	const events = runtime.runtimeStore.listEvents(snapshot.runId);
	const selection = readImplementationSelection(snapshot, events);
	const event = events.findLast(entry => entry.eventType === 'RUN_AUTHORIZED');
	const { interruptId, responseArtifact } = event?.payload ?? {};
	if (!selection || !event || !event.stateHash || event.runtimeRevision > snapshot.runtimeRevision ||
		event.payload.implementationSelectionHash !== snapshot.implementationSelectionHash ||
		event.outputHash !== sha256(event.payload) || sha256(event.payload.authorization) !== sha256(approval) ||
		typeof interruptId !== 'string' || typeof responseArtifact !== 'string' ||
		snapshot.approvedPlanPolicyHash !== approval.approvedPlanPolicyHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'No matching pinned operator approval receipt');
	}
	const interrupt = runtime.runtimeStore.getInterrupt(interruptId);
	const response = runtime.artifactStore.readJson(responseArtifact);
	if (!interrupt || interrupt.runId !== snapshot.runId || interrupt.kind !== 'authorization' || interrupt.status !== 'RESOLVED' ||
		interrupt.responseArtifact !== responseArtifact || response.interruptId !== interrupt.interruptId ||
		response.stateHash !== interrupt.stateHash || sha256(response.envelope) !== sha256(approval)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned approval receipt does not match the recorded operator response');
	}
	return { approvalDigest: sha256(approval), capabilityDigest: selection.capabilityDigest };
}

export function getSelectedApproval(
	runtime: AuthorizationRuntime & Pick<WorkflowRuntimeLike, 'frozenRouteWorkspace' | 'now'>,
	snapshot: Readonly<RuntimeState>,
) {
	if (!runtime.frozenRouteWorkspace) assertOrdinaryAuthorizationAllowed(snapshot);
	const approval = runtime.runtimeStore.getAuthorization(snapshot.runId);
	if (!approval) throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned run requires an operator approval');
	readPinnedAuthorizationEvidence(runtime, snapshot, approval);
	return validatePinnedAuthorization(approval, runtime.rootDir, snapshot, approval.baseCommitSha, runtime.now());
}

export function getPlanningAuthorization(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>): RunAuthorizationRecord {
	return snapshot.implementationSelectionHash ? getSelectedApproval(runtime, snapshot) : getAndValidateAuthorization(runtime, snapshot);
}
