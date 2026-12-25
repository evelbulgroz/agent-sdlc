import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createImplementationGovernor, executeOperation } from '@evelbulgroz/model-usage-govenor';
import { FakeModelAdapter } from '@evelbulgroz/model-usage-govenor/adapters/fake';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { baseRequest, enabledFakePolicy, writePolicy } from '@evelbulgroz/model-usage-govenor/test-support';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, validateRuntimeState } from '../policy/contracts.ts';
import { H, TIME, makeFixture } from '../testing/quality-test-support.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { authorizeFrozenRouteRegistration, registerFrozenImplementationRoute } from './frozen-route-registration.ts';
import { createPrepareWorkspaceNode } from './nodes/workspace.ts';
import { authorizePriorImplementationOperations, prefreezeDispatchEvidence } from './prefreeze-route-authority.ts';

function openReview(t, versioned = true) {
	const fixture = makeFixture('prefreeze-route');
	t.after(() => fixture.close());
	const { runId, store } = fixture;
	const state = {
		schemaVersion: '1.0.0', runId, threadId: 'thread', runtimeRevision: 0, state: 'REVIEWING_PLAN',
		goalArtifact: H, draftArtifact: H, draftHash: H, approvedSpecHash: H, taskPlanHash: H,
		completeness: { complete: true, missingFields: [], ambiguousFields: [] }, pendingInterruptId: null,
		modelOperations: [], workflowHash: H, roleHash: H, promptPolicyHash: H, capabilitySetHash: H, evaluatorSetHash: H,
		completenessHash: H, activeModelOperationId: null, activeProposalArtifact: null, interviewRound: 0,
		specApprovalAttempt: 0, specCriticRepairPending: false, taskPlanFrozen: false, createdAt: TIME, updatedAt: TIME,
		...(versioned ? { repairAccountingVersion: '1.0.0' } : {}),
	};
	store.initializeRun(state, createEvent({ eventType: 'RUN_INITIALIZED', runId, runtimeRevision: 0,
		state, causalId: 'initial', payload: { goalArtifact: H, draftArtifact: H }, now: TIME }));
	const freeze = () => {
		const frozen = { ...state, state: 'PREPARING_WORKSPACE', taskPlanFrozen: true, runtimeRevision: 1 };
		store.saveTransition(0, frozen, createEvent({ eventType: 'PLAN_FROZEN', runId,
			runtimeRevision: 1, state: frozen, causalId: 'frozen', payload: {}, now: TIME }));
	};
	return { ...fixture, state: store.getRun(runId), freeze };
}

function openQualifiedReview(t, routeId) {
	const { runId, rootDir, auth, plan, snapshot } = taskQualityFixture(t, { versionedRepairs: true });
	const databasePath = path.join(rootDir, 'freeze.sqlite');
	const store = new RuntimeStore(databasePath);
	t.after(() => store.close());
	const artifact = new ArtifactStore({ artifactsDir: path.join(rootDir, 'freeze-artifacts'), runtimeStore: store })
		.writeText('fixture-goal', 'Verify frozen route registration');
	const initialPayload = { goalArtifact: artifact, draftArtifact: artifact };
	const state = validateRuntimeState({ ...snapshot, ...initialPayload, state: 'REVIEWING_PLAN', taskPlanFrozen: false });
	store.initializeRun(state, createEvent({ eventType: 'RUN_INITIALIZED', runId, runtimeRevision: 0,
		state, input: { goalArtifact: artifact }, output: { draftArtifact: artifact }, payload: initialPayload,
		causalId: 'initial', now: TIME }));
	store.saveAuthorization({
		...auth, schemaVersion: '2.0.0', implementationRouteId: routeId, implementationTransport: 'api-call',
		implementationCostCeilingMicrousd: 1000, implementationCredentialMode: 'dedicated-api-key',
		implementationDataScope: { readablePaths: ['src/a.ts'], artifacts: [], checks: [] },
	});
	store.saveTaskPlan(plan, auth.approvedPlanPolicyHash);
	function freeze() {
		const frozen = validateRuntimeState({ ...state, state: 'PREPARING_WORKSPACE', taskPlanFrozen: true, runtimeRevision: 1 });
		return store.saveTransition(0, frozen, createEvent({ eventType: 'PLAN_FROZEN', runId, runtimeRevision: 1,
			state: frozen, input: state, output: {}, causalId: 'frozen', now: TIME }));
	}
	return { runId, store, state, freeze, databasePath, rootDir, auth: store.getAuthorization(runId) };
}

test('a same-run governor binding accepts durable plan-critic evidence across engine reopen', async t => {
	const pinnedRoute = 'openai-compatible-quality';
	const { runId, store, state, freeze, rootDir, databasePath, auth } = openQualifiedReview(t, pinnedRoute);
	const policy = enabledFakePolicy();
	policy.routes.find(route => route.id === pinnedRoute).enabled = true;
	policy.profiles['fixture-review'] = structuredClone(policy.profiles['agent-sdlc-default']);
	policy.profiles['fixture-review'].routeIds = ['fake-governed'];
	const options = { stateRoot: path.join(rootDir, 'governor'), policyPath: writePolicy(rootDir, policy),
		localPolicyPath: null, machineLocalPolicyPath: null, now: () => new Date(TIME) };
	const api = new FakeModelAdapter('fake-governed', [{ status: 'succeeded', output: { ok: true },
		usage: { promptTokens: 1, completionTokens: 1, source: 'provider' } }]);
	const profile = 'fixture-review';
	const earlier = baseRequest({ runId, operationId: 'plan-review', profile });
	const attest = prefreezeDispatchEvidence(store, state, 'plan-critic');
	attest(earlier.operationId, profile);
	attest(earlier.operationId, profile);
	const result = await executeOperation(earlier, { ...options, adapters: new Map([[api.routeId, api]]) });
	assert.equal(result.status, 'succeeded');
	const ledger = new ModelUsageLedger({ stateRoot: options.stateRoot, now: options.now });
	const before = ledger.readEnvelope(runId);
	const frozen = freeze();
	assert.throws(() => attest('stale-review', profile), { code: 'OPERATION_NOT_PERMITTED' });
	const governorFor = engine => createImplementationGovernor({
		...options, ledgerWrites: 'readers-upgraded',
		authorizeRun: binding => authorizeFrozenRouteRegistration(engine, frozen, binding, options.now()),
		authorizeTask: () => false, authorizeRecovery: () => false,
		authorizePriorOperations: (binding, operations) => authorizePriorImplementationOperations(engine, binding, operations),
	});
	const governor = governorFor(store);
	const qualify = async () => {
		const route = { consumer: 'agent-sdlc', profile: 'agent-sdlc-default', routeId: pinnedRoute };
		const assessment = governor.assessImplementationRoute({ runId, ...route });
		assert.equal(assessment.eligible, true);
		return { ...route, runId, schemaVersion: '1.0.0', transport: 'api-call', criticProfiles: [profile],
			policyDigest: assessment.policyDigest, runtimeDigest: assessment.runtimeDigest, planDigest: frozen.taskPlanHash,
			approvalDigest: sha256(auth), dataScopeDigest: sha256(auth.implementationDataScope), baseCommitSha: auth.baseCommitSha,
			credentialMode: 'dedicated-api-key', deadlineAtMs: Math.min(Date.parse(auth.expiresAt), assessment.existingRunDeadlineAtMs),
			costCeilingMicrousd: 1000 };
	};
	const candidate = await qualify();
	assert.equal(authorizeFrozenRouteRegistration(store, frozen, candidate, options.now()), false);
	for (const operationId of ['missing', '', null]) {
		assert.equal(authorizePriorImplementationOperations(store, candidate, [{ operationId, profile, consumer: 'agent-sdlc' }]), false);
	}
	assert.equal(authorizePriorImplementationOperations(store, candidate,
		[{ operationId: earlier.operationId, profile: candidate.profile, consumer: 'agent-sdlc' }]), false);
	const crash = new Error('registration response lost');
	let committedRef;
	await assert.rejects(registerFrozenImplementationRoute(store, frozen, {
		qualify,
		register: async binding => {
			committedRef = await governor.registerImplementationRun(binding);
			throw crash;
		},
	}, options.now), crash);
	assert.deepEqual(store.listEvents(runId).filter(e => e.eventType.startsWith('IMPLEMENTATION_REGISTRATION')).map(e => e.eventType),
		['IMPLEMENTATION_REGISTRATION_INTENDED']);
	const prepareWith = engine => createPrepareWorkspaceNode({
		runtimeStore: engine, currentOrAlreadyAdvanced: () => null,
		gitCli: () => assert.fail('must not materialize an unpinned workspace for a registered route'),
	});
	await assert.rejects(prepareWith(store)({ snapshot: frozen }), /cannot enter the unpinned implementation workflow/);
	const reopened = new RuntimeStore(databasePath);
	try {
		const restarted = governorFor(reopened);
		await assert.rejects(restarted.registerImplementationRun({ ...candidate, costCeilingMicrousd: 1001 }),
			error => error.metadata.reason === 'implementation-authority');
		const port = { qualify: () => assert.fail('must not requalify a persisted intent'), register: restarted.registerImplementationRun };
		assert.deepEqual(await registerFrozenImplementationRoute(reopened, frozen, port, options.now), committedRef);
		assert.deepEqual(await registerFrozenImplementationRoute(reopened, frozen, {
			...port, register: () => assert.fail('completed registrations do not make a governor call'),
		}, options.now), committedRef);
		const events = reopened.listEvents(runId).filter(e => e.eventType.startsWith('IMPLEMENTATION_REGISTRATION'));
		assert.deepEqual(events.map(e => e.eventType), ['IMPLEMENTATION_REGISTRATION_INTENDED', 'IMPLEMENTATION_REGISTRATION_COMPLETED']);
		assert.deepEqual(events[0].payload, candidate);
		assert.deepEqual(events[1].payload, committedRef);
		await assert.rejects(prepareWith(reopened)({ snapshot: frozen }), /cannot enter the unpinned implementation workflow/);
		assert.deepEqual(reopened.integrity.reconcile(runId).authorization, auth);
		const after = ledger.readEnvelope(runId);
		assert.equal(after.runDeadlineAt, before.runDeadlineAt);
		assert.deepEqual(after.operations, before.operations);
		assert.deepEqual(after.attempts, before.attempts);
		assert.equal(after.implementation.digest, committedRef.digest);
		assert.equal(api.callCount, 1);
	} finally { reopened.close(); }
});

test('invalid qualification and a wrong receipt cannot complete the registration gate', async t => {
	const { runId, store, state, auth, freeze } = openQualifiedReview(t, 'fixture-route');
	const frozen = freeze();
	const now = () => new Date(TIME);
	const candidate = {
		runId, schemaVersion: '1.0.0', consumer: 'agent-sdlc', routeId: 'fixture-route',
		profile: 'fixture-implementer', criticProfiles: [], transport: 'api-call', credentialMode: 'dedicated-api-key',
		approvalDigest: sha256(auth), planDigest: frozen.taskPlanHash, baseCommitSha: auth.baseCommitSha,
		dataScopeDigest: sha256(auth.implementationDataScope), policyDigest: H, runtimeDigest: H,
		deadlineAtMs: Date.parse(auth.expiresAt), costCeilingMicrousd: 1000,
	};
	const noRegister = () => assert.fail('invalid qualification cannot reach the governor');
	await assert.rejects(registerFrozenImplementationRoute(store, state, { qualify: noRegister, register: noRegister }, now),
		{ code: 'OPERATION_NOT_PERMITTED' });
	for (const [invalid, code] of [[null, 'INVALID_CONTRACT'], [{ ...candidate, routeId: '' }, 'INVALID_CONTRACT'],
		...[{ planDigest: H }, { routeId: 'swapped-route' }, { costCeilingMicrousd: 1001 },
			{ dataScopeDigest: H }, { transport: 'cli-segment' }].map(patch => [{ ...candidate, ...patch }, 'AUTHORIZATION_INVALID'])]) {
		await assert.rejects(registerFrozenImplementationRoute(store, frozen, {
			qualify: async () => invalid, register: noRegister,
		}, now), { code });
	}
	assert.ok(!store.listEvents(runId).some(e => e.eventType.startsWith('IMPLEMENTATION_REGISTRATION')));
	const prepare = createPrepareWorkspaceNode({
		runtimeStore: store, currentOrAlreadyAdvanced: () => null, gitCli: noRegister,
	});
	await assert.rejects(prepare({ snapshot: frozen }), /Approved implementation pin cannot enter/);
	await assert.rejects(registerFrozenImplementationRoute(store, frozen, {
		qualify: async () => candidate, register: async () => ({ runId, digest: H }),
	}, now), { code: 'STORE_RECONCILIATION_FAILED' });
	assert.throws(() => store.saveAuthorization({ ...auth, expiresAt: '2026-11-03T00:00:00.000Z' }),
		{ code: 'AUTHORIZATION_INVALID' });
	await assert.rejects(registerFrozenImplementationRoute(store, frozen, { qualify: noRegister, register: noRegister },
		() => new Date(auth.expiresAt)), { code: 'AUTHORIZATION_EXPIRED' });
	assert.deepEqual(store.listEvents(runId).filter(e => e.eventType.startsWith('IMPLEMENTATION_REGISTRATION')).map(e => e.eventType),
		['IMPLEMENTATION_REGISTRATION_INTENDED']);
});

test('legacy and wrong-stage dispatch cannot mint freeze authority', t => {
	const legacy = openReview(t, false);
	assert.equal(prefreezeDispatchEvidence(legacy.store, legacy.state, 'plan-critic'), undefined);
	const versioned = openReview(t);
	const attest = prefreezeDispatchEvidence(versioned.store, versioned.state, 'spec-critic');
	assert.throws(() => attest('forged', 'fixture-review'), { code: 'OPERATION_NOT_PERMITTED' });
	assert.equal(versioned.store.listEvents(versioned.runId).filter(event => event.eventType === 'MODEL_OPERATION_REQUESTED').length, 0);
});
