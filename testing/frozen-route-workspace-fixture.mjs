import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createAuthorizationInterrupt } from '../cli/hitl.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, validateRuntimeState } from '../policy/contracts.ts';
import { resolvePinnedAuthorization } from '../policy/pinned-authorization.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { createPrepareWorkspaceNode } from '../workflow/nodes/workspace.ts';

export function workspaceFixture(t, input, previous, {
	accepted = false, withReceipt = true, useRuntimeHashes = false, useRuntimePaths = false,
} = {}) {
	const { approval, capability, now, rootDir, plan, planDigest, manifest } = input;
	const profileFile = path.join(rootDir, '.agents/sdlc-host.json');
	const host = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
	const writeCapability = route => fs.writeFileSync(profileFile, JSON.stringify({
		...host, schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [route] },
		...(useRuntimePaths ? { stateDir: 'route-workspace' } : {}),
	}));
	writeCapability(capability);
	const runtimeDir = path.join(rootDir, 'route-workspace', ...(useRuntimePaths ? [plan.runId] : []));
	fs.mkdirSync(runtimeDir, { recursive: useRuntimePaths });
	const db = path.join(runtimeDir, 'runtime.sqlite');
	const store = new RuntimeStore(db);
	t.after(() => store.close());
	const artifacts = new ArtifactStore({ runtimeStore: store, artifactsDir: path.join(runtimeDir, 'artifacts') });
	const goalArtifact = artifacts.writeText('goal', 'Verify the frozen workspace boundary');
	const draftArtifact = artifacts.writeJson('draft', input.draft ?? { goal: 'Verify the frozen workspace boundary' });
	const taskManifestArtifact = artifacts.writeJson('manifest', manifest);
	const implementationSelection = { schemaVersion: '1.0.0', routeId: capability.routeId,
		capabilityDigest: sha256(capability), taskManifestHash: approval.taskManifestHash };
	const implementationSelectionHash = sha256(implementationSelection);
	const initial = validateRuntimeState({
		...previous.getRun(plan.runId), state: withReceipt ? 'SPEC_APPROVED' : 'REVIEWING_PLAN',
		...(useRuntimeHashes ? new RoleRegistry({ rootDir }).load().hashes : {}),
		repairAccountingVersion: '1.0.0', implementationSelectionHash, goalArtifact, draftArtifact, taskManifestArtifact,
		taskManifestHash: approval.taskManifestHash, taskPlanHash: planDigest,
		approvedSpecHash: approval.approvedSpecHash, approvedPlanPolicyHash: approval.approvedPlanPolicyHash,
		...(input.draft ? { draftHash: approval.approvedSpecHash } : {}),
	});
	store.initializeRun(initial, createEvent({ eventType: 'RUN_INITIALIZED', runId: initial.runId, runtimeRevision: 0,
		state: initial, causalId: 'initialize', input: { goalArtifact, implementationSelectionHash }, output: { draftArtifact },
		payload: { goalArtifact, draftArtifact, implementationSelection }, now }));
	let state = initial;
	function step(to, eventType, updates = {}, payload = {}, effects = {}) {
		const next = validateRuntimeState({ ...state, ...updates, state: to, runtimeRevision: state.runtimeRevision + 1 });
		state = store.saveTransition(state.runtimeRevision, next, createEvent({
			eventType, runId: next.runId, runtimeRevision: next.runtimeRevision, state: next, input: state, output: payload,
			causalId: `fixture-${next.runtimeRevision}`, payload, now,
		}), effects);
	}
	store.saveAuthorization(approval);
	if (withReceipt) {
		const { card } = resolvePinnedAuthorization(rootDir, initial, capability.routeId);
		const request = createAuthorizationInterrupt({ runId: initial.runId, runtimeRevision: 1, approvedSpecHash: initial.approvedSpecHash,
			baseCommitSha: approval.baseCommitSha, implementationRoute: card });
		const { interruptId, stateHash } = request;
		const requestArtifact = artifacts.writeJson('authorization-interrupt', request.payload);
		step('WAITING_FOR_AUTHORIZATION', 'AUTHORIZATION_REQUESTED', { pendingInterruptId: interruptId }, { interruptId, requestArtifact },
			{ createInterrupt: { interruptId, runId: initial.runId, kind: 'authorization', stateHash, requestArtifact, createdAt: now.toISOString() } });
		const authorization = store.getAuthorization(initial.runId);
		const responseArtifact = artifacts.writeJson('operator-response', { schemaVersion: '1.0.0', interruptId, stateHash, envelope: authorization });
		store.recordInterruptResponse(interruptId, responseArtifact);
		step('PLANNING_TASKS', 'RUN_AUTHORIZED', { pendingInterruptId: null },
			{ interruptId, implementationSelectionHash, responseArtifact, authorization }, { resolveInterruptId: interruptId });
		step('EVALUATING_POLICY', 'TASK_PLAN_GENERATED');
		step('REVIEWING_PLAN', 'POLICY_GATE_EVALUATED');
	}
	store.saveTaskPlan(plan, approval.approvedPlanPolicyHash);
	if (accepted) step('WAITING_FOR_PLAN_ACCEPTANCE', 'PLAN_CRITIC_COMPLETED');
	step('PREPARING_WORKSPACE', 'PLAN_FROZEN', { taskPlanFrozen: true }, { hasP1: accepted });
	const frozen = state;
	const node = (engine, port) => createPrepareWorkspaceNode({
		rootDir, now: () => now, runtimeStore: engine, currentOrAlreadyAdvanced: () => null,
		frozenRouteWorkspace: port && { ...port, criticProfiles: input.criticProfiles },
		artifactStore: new ArtifactStore({ runtimeStore: engine, artifactsDir: artifacts.artifactsDir }),
		gitCli: (cmd, argv, options) => {
			assert.ok(argv.includes('cat-file') || argv.includes('ls-tree'), 'must not create a workspace');
			return execFileSync(cmd, argv, options);
		},
	})({ snapshot: frozen });
	const registrationEvents = engine => engine.listEvents(frozen.runId)
		.filter(event => event.eventType.startsWith('IMPLEMENTATION_REGISTRATION'));
	const manifestFile = path.join(artifacts.artifactsDir, `${taskManifestArtifact}.json`);
	return { db, store, frozen, node, registrationEvents, writeCapability, manifestFile, artifactsDir: artifacts.artifactsDir };
}
