import type {
	createImplementationGovernor, ImplementationBindingRef, ImplementationGovernorOptions, ImplementationRunBinding,
} from '@evelbulgroz/model-usage-govenor';
import { resolveImplementationRouteConfiguration } from '../host/implementation-route-capability.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { assertAuthorizationMatchesImplementationSelection, readImplementationSelection } from '../policy/implementation-selection.ts';
import { readBoundTaskManifest } from './bound-task-manifest.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';
import { assertUnpinnedWorkspace, authorizeFrozenRouteRegistration, registerFrozenImplementationRoute } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { readPinnedAuthorizationEvidence } from './pinned-authorization.ts';
import { authorizePriorImplementationOperations } from './prefreeze-route-authority.ts';
import { qualifyFrozenImplementationRoute } from './qualify-frozen-route.ts';
import type { PinnedCodexQualificationPort } from './pinned-codex-workflow.ts';

type Governor = ReturnType<typeof createImplementationGovernor>;
type Qualification = Parameters<typeof qualifyFrozenImplementationRoute>[0];
type RegistrationAuthority = Pick<ImplementationGovernorOptions, 'authorizeRun' | 'authorizePriorOperations'>;
export interface FrozenRouteWorkspacePort {
	readonly governor: Pick<Governor, 'assessImplementationRoute'> & {
		registerImplementationRun(binding: Readonly<ImplementationRunBinding>, authority: RegistrationAuthority): Promise<ImplementationBindingRef>;
	};
	readonly criticProfiles?: Qualification['criticProfiles'];
	readonly codexCandidateQualification?: PinnedCodexQualificationPort;
	/** Read-only facts the pre-admit probe may inspect; never used to dispatch. */
	readonly probe?: { readonly delegatedRoot: string };
}

export function guardWorkspaceRoute(
	runtime: Pick<WorkflowRuntimeLike, 'artifactStore' | 'runtimeStore' | 'rootDir' | 'gitCli' | 'now'>,
	snapshot: Readonly<RuntimeState>,
	port?: FrozenRouteWorkspacePort,
): void | Promise<ImplementationBindingRef> {
	const { runtimeStore, rootDir, gitCli, now } = runtime;
	const approval = port ? runtimeStore.getAuthorization(snapshot.runId) : null;
	if (!port || approval?.schemaVersion !== '2.0.0' || approval.implementationRouteId === null) {
		assertUnpinnedWorkspace(runtimeStore, snapshot);
		return;
	}
	const selection = readImplementationSelection(runtimeStore.getRun(snapshot.runId), runtimeStore.listEvents(snapshot.runId));
	if (!selection) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Frozen route has no initialized implementation selection', {
			reason: 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED', routeId: approval.implementationRouteId,
		});
	}
	assertAuthorizationMatchesImplementationSelection(approval, selection);
	readPinnedAuthorizationEvidence(runtime, snapshot, approval);

	return registerFrozenImplementationRoute(runtimeStore, snapshot, {
		qualify: async ({ approval, state, plan }) => {
			readPinnedAuthorizationEvidence(runtime, state, approval);
			const { capability, commandPolicy } = resolveImplementationRouteConfiguration(rootDir, approval.implementationRouteId);
			if (selection.capabilityDigest !== sha256(capability)) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Frozen route has no matching approved host capability', {
					reason: 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED', routeId: approval.implementationRouteId,
				});
			}
			const manifest = readBoundTaskManifest(runtime, state);
			if (!manifest || !state.taskPlanHash) {
				throw new SdlcError('TASK_PLAN_INVALID', 'Frozen route requires a bound task manifest and plan');
			}
			return qualifyFrozenImplementationRoute({
				rootDir, gitCli, approval, capability, manifest, plan, planDigest: state.taskPlanHash,
				configuredChecks: resolveFrozenRouteChecks(capability, commandPolicy, approval, plan.tasks),
				criticProfiles: port.criticProfiles ?? ['agent-sdlc-default', 'critic-review'],
				assess: request => port.governor.assessImplementationRoute(request), now: now(),
			}).binding;
		},
		register: binding => port.governor.registerImplementationRun(binding, {
			authorizeRun: candidate => authorizeFrozenRouteRegistration(runtimeStore, snapshot, candidate, now()),
			authorizePriorOperations: (candidate, operations) =>
				authorizePriorImplementationOperations(runtimeStore, candidate, operations),
		}),
	}, now).then(ref => {
		if (approval.implementationTransport === 'cli-segment' && port.codexCandidateQualification) return ref;
		// Registration is not authority to use the ordinary unpinned downstream nodes.
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned implementation dispatch is not enabled', {
			reason: 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED', routeId: approval.implementationRouteId,
		});
	});
}
