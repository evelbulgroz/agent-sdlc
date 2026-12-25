// Authorization nodes: prepare, wait for, and apply the run authorization envelope.

import { interrupt } from '@langchain/langgraph';
import { createAuthorizationInterrupt, validatePendingResponse } from '../../cli/hitl.ts';
import { validateAuthorizationEnvelope } from '../../policy/authorization.ts';
import { sha256, type RuntimeState } from '../../policy/contracts.ts';
import { SdlcError } from '../../policy/errors.ts';
import { assertOrdinaryAuthorizationAllowed } from '../../policy/implementation-selection.ts';
import { readAuthorizationBaseCommit, type GraphStateValues, type WorkflowRuntimeLike } from '../node-helpers.ts';
import { readPinnedAuthorizationCard } from '../pinned-authorization.ts';

export function createPrepareAuthorizationNode(runtime: WorkflowRuntimeLike) {
	return async ({
		snapshot,
	}: GraphStateValues): Promise<{ snapshot: Readonly<RuntimeState> }> => {
		const advanced = runtime.currentOrAlreadyAdvanced(snapshot);
		if (advanced) return { snapshot: advanced };
		if (!runtime.frozenRouteWorkspace) assertOrdinaryAuthorizationAllowed(snapshot);
		const auth = runtime.runtimeStore.getAuthorization(snapshot.runId);
		if (auth && !snapshot.implementationSelectionHash) {
			const next = runtime.transition(snapshot, {
				to: 'PLANNING_TASKS',
				eventType: 'RUN_AUTHORIZED',
				causalId: `authorized-${snapshot.runtimeRevision}`,
				updates: {
					approvedPlanPolicyHash: auth.approvedPlanPolicyHash,
					semanticRepairsCount: 0,
				},
				payload: { authorization: auth },
			});
			await runtime.onBoundary('authorization-transition-recorded', {
				runId: next.runId,
				runtimeRevision: next.runtimeRevision,
			});
			return { snapshot: next };
		}
		const baseCommitSha = readAuthorizationBaseCommit(runtime);
		const implementationRoute = readPinnedAuthorizationCard(runtime, snapshot, baseCommitSha);
		const request = createAuthorizationInterrupt({
			runId: snapshot.runId,
			runtimeRevision: snapshot.runtimeRevision + 1,
			approvedSpecHash: snapshot.approvedSpecHash ?? '',
			baseCommitSha,
			implementationRoute,
		});
		const requestArtifact = runtime.artifactStore.writeJson(
			'authorization-interrupt',
			request.payload,
		);
		const next = runtime.transition(snapshot, {
			to: 'WAITING_FOR_AUTHORIZATION',
			eventType: 'AUTHORIZATION_REQUESTED',
			causalId: request.interruptId,
			updates: {
				pendingInterruptId: request.interruptId,
			},
			payload: { interruptId: request.interruptId, requestArtifact },
			effects: {
				createInterrupt: {
					interruptId: request.interruptId,
					runId: snapshot.runId,
					kind: 'authorization',
					stateHash: request.stateHash,
					requestArtifact,
					createdAt: runtime.now().toISOString(),
				},
			},
		});
		await runtime.onBoundary('authorization-request-transition-recorded', {
			runId: next.runId,
			runtimeRevision: next.runtimeRevision,
		});
		return { snapshot: next };
	};
}

export function createAskAuthorizationNode(runtime: WorkflowRuntimeLike) {
	return ({
		snapshot,
	}: GraphStateValues): { snapshot: Readonly<RuntimeState>; humanResponse: unknown } => {
		if (!snapshot.pendingInterruptId) return { snapshot, humanResponse: null };
		const pending = runtime.runtimeStore.getInterrupt(snapshot.pendingInterruptId);
		if (!pending) return { snapshot, humanResponse: null };
		const request = runtime.artifactStore.readJson(pending.requestArtifact);
		const humanResponse: unknown = interrupt(request);
		return { snapshot, humanResponse };
	};
}

export function createApplyAuthorizationNode(runtime: WorkflowRuntimeLike) {
	return async ({
		snapshot,
		humanResponse,
	}: GraphStateValues): Promise<{
		snapshot: Readonly<RuntimeState>;
		humanResponse: null;
	}> => {
		const advanced = runtime.currentOrAlreadyAdvanced(snapshot);
		if (advanced) return { snapshot: advanced, humanResponse: null };
		if (!runtime.frozenRouteWorkspace) assertOrdinaryAuthorizationAllowed(snapshot);
		if (!snapshot.pendingInterruptId) return { snapshot, humanResponse: null };
		const pending = runtime.runtimeStore.getInterrupt(snapshot.pendingInterruptId);
		if (!pending) return { snapshot, humanResponse: null };
		const request = runtime.artifactStore.readJson(pending.requestArtifact);
		const validated = validatePendingResponse({
			rootDir: runtime.rootDir,
			state: snapshot,
			interrupt: pending,
			request,
			response: humanResponse,
			now: runtime.now(),
		});
		const envelope = validated.envelope ?? validateAuthorizationEnvelope(validated.response, {
			rootDir: runtime.rootDir,
			currentRunId: snapshot.runId,
			currentSpecHash: snapshot.approvedSpecHash ?? undefined,
			currentTaskManifestHash: snapshot.taskManifestHash,
			now: runtime.now(),
		});
		const apply = () => {
			const recorded = runtime.runtimeStore.getInterrupt(pending.interruptId);
			const responseArtifact = recorded?.responseArtifact;
			if (snapshot.implementationSelectionHash && (!validated.envelope || recorded?.status !== 'RESPONSE_RECORDED' ||
				!responseArtifact || sha256(runtime.artifactStore.readJson(responseArtifact)) !== sha256(validated.response))) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned authorization requires the exact recorded operator response');
			}
			runtime.runtimeStore.saveAuthorization(envelope);
			return runtime.transition(snapshot, {
				to: 'PLANNING_TASKS',
				eventType: 'RUN_AUTHORIZED',
				causalId: pending.interruptId,
				updates: {
					pendingInterruptId: null,
					approvedPlanPolicyHash: envelope.approvedPlanPolicyHash,
					semanticRepairsCount: 0,
				},
				payload: { interruptId: pending.interruptId, authorization: envelope, ...(snapshot.implementationSelectionHash
					? { implementationSelectionHash: snapshot.implementationSelectionHash, responseArtifact } : {}) },
				effects: { resolveInterruptId: pending.interruptId },
			});
		};
		const next = snapshot.implementationSelectionHash ? runtime.runtimeStore.transaction(apply) : apply();
		await runtime.onBoundary('authorization-transition-recorded', {
			runId: next.runId,
			runtimeRevision: next.runtimeRevision,
		});
		return { snapshot: next, humanResponse: null };
	};
}
