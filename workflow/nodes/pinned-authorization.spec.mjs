import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { validatePendingResponse } from '../../cli/hitl.ts';
import { computeContinuation } from '../../cli/continuation.ts';
import { projectHostInvocation } from '../../cli/host-invocation.ts';
import { shellReply, shellWatch } from '../../cli/shell-driver.ts';
import { ArtifactStore } from '../../persistence/artifacts.ts';
import { RuntimeStore } from '../../persistence/runtime-store.ts';
import { createDefaultAuthorizationEnvelope, validateAuthorizationEnvelope } from '../../policy/authorization.ts';
import { createEvent, sha256, validateRuntimeState } from '../../policy/contracts.ts';
import { TIME } from '../../testing/quality-test-support.ts';
import { implementationRouteFixture } from '../../testing/shell-driver-support.ts';
import { taskQualityFixture } from '../../testing/task-quality-fixture.ts';
import { SdlcWorkflowRuntime } from '../graph.ts';
import { getPlanningAuthorization, readPinnedAuthorizationEvidence } from '../pinned-authorization.ts';
import { taskManifestHash } from '../specification.ts';
import { createApplyAuthorizationNode, createPrepareAuthorizationNode } from './authorization.ts';

async function setup(t) {
	const fixture = taskQualityFixture(t);
	const { rootDir, runId, auth, plan, snapshot, base } = fixture;
	const profileFile = path.join(rootDir, '.agents/sdlc-host.json');
	const host = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
	const route = implementationRouteFixture();
	const writeHost = capability => fs.writeFileSync(profileFile, JSON.stringify({
		...host, schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [capability] },
	}));
	writeHost(route);
	const runtimeDir = path.join(rootDir, 'pinned-approval');
	fs.mkdirSync(runtimeDir);
	const db = path.join(runtimeDir, 'runtime.sqlite');
	const store = new RuntimeStore(db);
	t.after(() => store.close());
	const buildRuntime = runtimeStore => new SdlcWorkflowRuntime({
		...fixture.runtime, runtimeStore,
		artifactStore: new ArtifactStore({ runtimeStore, artifactsDir: path.join(runtimeDir, 'artifacts') }),
		frozenRouteWorkspace: { governor: {
			assessImplementationRoute: () => assert.fail('authorization must not contact the governor'),
			registerImplementationRun: () => assert.fail('authorization must not register the route'),
		} },
		gitCli: execFileSync,
	});
	const runtime = buildRuntime(store);
	const manifest = {
		schemaVersion: '2.0.0', slices: plan.slices,
		tasks: plan.tasks.map(task => ({
			taskId: task.taskId, sliceId: task.sliceId, targetPackage: task.targetPackage, authoredPaths: task.authoredPaths,
			pathPrefixes: task.pathPrefixes, dependsOn: task.dependsOn, deliveryLayers: task.deliveryLayers,
			generatedOutputs: [], dependencyMutations: [], verificationCommand: task.verificationCommand, generatorCommand: null,
			shadowPaths: { unhappy: 'Invalid input', timeout: 'Deadline', empty: 'Empty input', boundary: 'Maximum' },
			implementation: { schemaVersion: '1.0.0', checkIds: ['unit'],
				edits: task.authoredPaths.map(path => ({ path, mode: path === 'src/a.ts' ? 'replace-text' : 'create-text' })) },
		})),
	};
	const selection = { schemaVersion: '1.0.0', routeId: route.routeId, capabilityDigest: sha256(route),
		taskManifestHash: taskManifestHash(manifest) };
	const implementationSelectionHash = sha256(selection);
	const goalArtifact = runtime.artifactStore.writeText('goal', 'Verify selected authorization');
	const draftArtifact = runtime.artifactStore.writeJson('draft', { goal: 'Verify selected authorization' });
	const initial = validateRuntimeState({
		...snapshot, state: 'SPEC_APPROVED', taskPlanFrozen: false, taskPlanHash: null,
		goalArtifact, draftArtifact, taskManifestArtifact: runtime.artifactStore.writeJson('manifest', manifest),
		taskManifestHash: selection.taskManifestHash, implementationSelectionHash, repairAccountingVersion: '1.0.0',
	});
	store.initializeRun(initial, createEvent({ eventType: 'RUN_INITIALIZED', runId, runtimeRevision: 0,
		state: initial, input: { goalArtifact, implementationSelectionHash }, output: { draftArtifact },
		payload: { goalArtifact, draftArtifact, implementationSelection: selection }, causalId: 'initialize', now: TIME }));
	const { snapshot: waiting } = await createPrepareAuthorizationNode(runtime)({ snapshot: initial });
	const pending = store.getInterrupt(waiting.pendingInterruptId);
	const request = runtime.artifactStore.readJson(pending.requestArtifact);
	const legacy = createDefaultAuthorizationEnvelope({
		runId, approvedSpecHash: auth.approvedSpecHash, taskManifestHash: selection.taskManifestHash, baseCommitSha: base, rootDir,
		allowedPackages: auth.allowedPackages, allowedPathPrefixes: auth.allowedPathPrefixes,
		qualityPlan: auth.qualityPlan, now: runtime.now(),
	});
	const envelope = {
		...legacy, schemaVersion: '2.0.0',
		implementationRouteId: route.routeId, implementationTransport: route.transport,
		implementationCostCeilingMicrousd: 100, implementationCredentialMode: route.credential.mode,
		implementationDataScope: { readablePaths: ['src/a.ts'], artifacts: [], checks: [] },
	};
	const response = { schemaVersion: '1.0.0', interruptId: pending.interruptId, stateHash: pending.stateHash, envelope };
	const validate = (value, card = request) =>
		validatePendingResponse({ rootDir, state: waiting, interrupt: pending, request: card, response: value, now: runtime.now() });
	return { rootDir, db, buildRuntime, runtime, route, writeHost, store, waiting, pending,
		request, response, validate, legacy };
}

test('pinned approval requires an exact recorded response and survives SQLite reopen for planning', async t => {
	const { db, buildRuntime, runtime, route, store, waiting, pending, request, response, validate } = await setup(t);
	assert.equal(waiting.state, 'WAITING_FOR_AUTHORIZATION');
	assert.equal(request.baseCommitSha, response.envelope.baseCommitSha);
	assert.equal(request.implementationRoute.routeId, route.routeId);
	assert.equal(request.implementationRoute.selectionHash, waiting.implementationSelectionHash);
	assert.equal(JSON.stringify(request).includes(route.credential.slot), false);
	const apply = createApplyAuthorizationNode(runtime);
	await assert.rejects(apply({ snapshot: waiting, humanResponse: response }), { code: 'AUTHORIZATION_INVALID' });
	assert.equal(store.getAuthorization(waiting.runId), null);
	const { response: validated } = validate(response);
	assert.equal(validated.interruptId, pending.interruptId);
	store.recordInterruptResponse(pending.interruptId, runtime.artifactStore.writeJson('operator-response', validated));
	const reopened = new RuntimeStore(db);
	try {
		const resumed = buildRuntime(reopened);
		const { snapshot: authorized } = await createApplyAuthorizationNode(resumed)({
			snapshot: reopened.getRun(waiting.runId), humanResponse: resumed.artifactStore.readJson(
				reopened.getInterrupt(pending.interruptId).responseArtifact),
		});
		const approval = getPlanningAuthorization(resumed, authorized);
		assert.equal(authorized.state, 'PLANNING_TASKS');
		assert.equal(approval.implementationRouteId, route.routeId);
		assert.equal(reopened.getInterrupt(pending.interruptId).status, 'RESOLVED');
		assert.equal(readPinnedAuthorizationEvidence(resumed, authorized, approval).approvalDigest, sha256(approval));
		assert.deepEqual(reopened.integrity.reconcile(authorized.runId).authorization, approval);
		assert.throws(() => validateAuthorizationEnvelope(approval), { code: 'OPERATION_NOT_PERMITTED' });
	} finally { reopened.close(); }
});

test('a pinned card rejects stale state, altered scope, legacy envelopes, and changed host capability', async t => {
	const { route, writeHost, waiting, store, request, response, legacy, validate } = await setup(t);
	assert.throws(() => validate({ ...response, stateHash: 'wrong' }), { code: 'STALE_RESPONSE' });
	assert.throws(() => validate(response, { ...request, baseCommitSha: 'b'.repeat(40) }), { code: 'STALE_RESPONSE' });
	for (const envelope of [
		legacy, { ...response.envelope, baseCommitSha: 'b'.repeat(40) },
		{ ...response.envelope, implementationCostCeilingMicrousd: 25_001 },
		{ ...response.envelope, implementationDataScope: { ...response.envelope.implementationDataScope, readablePaths: ['src/unapproved.ts'] } },
	]) assert.throws(() => validate({ ...response, envelope }), { code: 'AUTHORIZATION_INVALID' });
	writeHost({ ...route, maxCostCeilingMicrousd: route.maxCostCeilingMicrousd + 1 });
	assert.throws(() => validate(response), error => error.metadata?.reason === 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED');
	assert.equal(store.getAuthorization(waiting.runId), null);
});

test('shell watch pauses for pinned authorization and shell reply preserves the exact operator binding', async t => {
	const { rootDir, waiting, pending, request, response, validate } = await setup(t);
	const inputs = { pendingInterrupt: { ...pending, request } };
	const continuation = computeContinuation(waiting, inputs);
	const hostInvocation = projectHostInvocation(waiting, inputs);
	assert.equal(continuation.action, 'answer');
	assert.deepEqual(hostInvocation.responseDocument, { ...response, envelope: null });
	assert.deepEqual(hostInvocation.responseSlots, { field: 'envelope' });
	assert.equal(projectHostInvocation(waiting).executable, false);
	const seen = [];
	const runCliFn = async args => {
		seen.push(args[0]);
		if (args[0] === 'status') return { exitCode: 2, result: { ok: true, continuation, hostInvocation } };
		assert.equal(args[0], 'resume');
		const submitted = JSON.parse(fs.readFileSync(args[args.indexOf('--response-file') + 1], 'utf8'));
		assert.deepEqual(submitted, response);
		validate(submitted);
		return { exitCode: 0, result: { ok: true } };
	};
	const options = { rootDir, runId: waiting.runId, runCliFn };
	assert.equal((await shellWatch(options)).continuation.action, 'answer');
	const responseFile = path.join(rootDir, 'reply.json');
	for (const [invalid, code] of [
		[{ ...response, stateHash: 'wrong' }, 'STALE_RESPONSE'],
		[{ ...response, envelope: null }, 'INVALID_INPUT'],
		[response.envelope, 'INVALID_INPUT'],
	]) {
		fs.writeFileSync(responseFile, JSON.stringify(invalid));
		await assert.rejects(shellReply({ ...options, responseFile }), { code });
	}
	assert.deepEqual(seen, ['status', 'status', 'status', 'status']);
	fs.writeFileSync(responseFile, JSON.stringify(response));
	await shellReply({ ...options, responseFile });
	assert.deepEqual(seen.slice(-2), ['status', 'resume']);
});
