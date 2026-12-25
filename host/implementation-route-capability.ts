import type { RunAuthorizationRecord } from '../policy/contracts.ts';
import { ImplementationRouteIdSchema } from '../policy/contracts/run-authorization-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { resolveCommandPolicy } from './command-policy.ts';
import { hasHostProfile, loadHostProfile } from './host-profile.ts';
import type { ImplementationRouteCapability } from './implementation-route-schema.ts';

type PinnedApproval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;

export function resolveImplementationRouteCapability(rootDir: string, routeId: string): Readonly<ImplementationRouteCapability> {
	return resolveImplementationRouteConfiguration(rootDir, routeId).capability;
}

export function resolveImplementationRouteConfiguration(rootDir: string, routeId: string) {
	if (!ImplementationRouteIdSchema.safeParse(routeId).success) {
		throw new SdlcError('INVALID_INPUT', 'Implementation route must be an exact route ID');
	}
	const profile = hasHostProfile(rootDir) ? loadHostProfile(rootDir) : null;
	const capability = profile?.implementationRoutes?.routes.find(route => route.routeId === routeId);
	if (!capability) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Implementation route is not configured for this host', {
			reason: 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED', routeId,
		});
	}
	return { capability, commandPolicy: resolveCommandPolicy(profile) };
}

export function assertImplementationApprovalWithinCapability(
	approval: Readonly<PinnedApproval>, capability: Readonly<ImplementationRouteCapability>,
): void {
	const scope = approval.implementationDataScope;
	const allowed = capability.dataScope;
	const pathSet = new Set(allowed.readablePaths);
	const artifactKinds = new Set(allowed.artifactKinds);
	const checkLimits = new Map(allowed.checks.map(check => [check.checkId, check.maxOutputBytes]));
	if (approval.implementationRouteId !== capability.routeId || approval.implementationTransport !== capability.transport ||
		approval.implementationCredentialMode !== capability.credential.mode ||
		approval.implementationCostCeilingMicrousd > capability.maxCostCeilingMicrousd ||
		scope.readablePaths.some(file => !pathSet.has(file)) ||
		scope.artifacts.some(artifact => !artifactKinds.has(artifact.kind)) ||
		scope.checks.some(check => check.maxOutputBytes > (checkLimits.get(check.checkId) ?? 0))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Implementation approval exceeds the selected host route capability', {
			reason: 'IMPLEMENTATION_ROUTE_SCOPE_EXCEEDED', routeId: capability.routeId,
		});
	}
}
