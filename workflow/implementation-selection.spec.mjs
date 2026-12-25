import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { createEvent, sha256 } from '../policy/contracts.ts';
import { readImplementationSelection } from '../policy/implementation-selection.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { H, TIME } from '../testing/quality-test-support.ts';
import { implementationRouteFixture, makeTempDir, writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { SdlcWorkflowRuntime } from './graph.ts';
import { createPrepareAuthorizationNode } from './nodes/authorization.ts';

const manifest = {
	schemaVersion: '2.0.0',
	slices: [{ sliceId: 'behavior', kind: 'vertical', goal: 'Deliver the behavior', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
	tasks: [{
		taskId: 'behavior-task', sliceId: 'behavior', targetPackage: 'src', authoredPaths: ['src/a.ts'],
		pathPrefixes: ['src'], generatedOutputs: [], dependsOn: [], deliveryLayers: ['application'],
		dependencyMutations: [], shadowPaths: { unhappy: 'Invalid input', timeout: 'Deadline', empty: 'Empty input', boundary: 'Maximum' },
		verificationCommand: ['pnpm', 'run', 'test:unit'], generatorCommand: null,
		implementation: { schemaVersion: '1.0.0', edits: [{ path: 'src/a.ts', mode: 'create-text' }], checkIds: ['unit'] },
	}],
};

function setup(t) {
	const rootDir = makeTempDir('implementation-selection');
	const now = () => new Date(TIME);
	const db = path.join(rootDir, 'runtime.sqlite');
	const store = new RuntimeStore(db);
	t.after(() => { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); });
	const route = implementationRouteFixture();
	const writeHost = capability => writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [capability] },
	});
	writeHost(route);
	const artifactStore = new ArtifactStore({ runtimeStore: store, artifactsDir: path.join(rootDir, 'artifacts') });
	const runtime = new SdlcWorkflowRuntime({
		rootDir, now, artifactStore, runtimeStore: store, registry: new RoleRegistry({ rootDir }),
		governor: { execute: () => assert.fail('must not dispatch') },
		gitCli: () => assert.fail('must not invoke Git'),
	});
	const options = { runId: '2026-12-01-route-selection', goal: 'Verify implementation selection', taskManifest: manifest,
		implementationSelection: { routeId: route.routeId, capabilityDigest: sha256(route) } };
	return { rootDir, db, store, runtime, route, writeHost, options, now };
}

test('persists the selected capability and manifest through reopen without authorizing or dispatching', async t => {
	const { db, store, runtime, route, options } = setup(t);
	const initial = runtime.initialize(options);
	assert.equal(initial.repairAccountingVersion, '1.0.0');
	assert.equal(store.getAuthorization(initial.runId), null);
	await assert.rejects(createPrepareAuthorizationNode(runtime)({ snapshot: initial }),
		error => error.metadata?.reason === 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
	const reopened = new RuntimeStore(db);
	try {
		const state = reopened.getRun(initial.runId);
		const events = reopened.listEvents(initial.runId);
		const selection = { schemaVersion: '1.0.0', ...options.implementationSelection, taskManifestHash: state.taskManifestHash };
		assert.deepEqual(readImplementationSelection(state, events), selection);
		assert.equal(state.implementationSelectionHash, sha256(selection));
		assert.equal(JSON.stringify(events).includes(route.credential.slot), false);
		assert.equal(reopened.integrity.reconcile(initial.runId).authorization, null);
		events[0].payload.implementationSelection.routeId = 'other-route';
		reopened.database.prepare('UPDATE events SET event_json = ? WHERE event_id = ?')
			.run(JSON.stringify(events[0]), events[0].eventId);
		assert.throws(() => reopened.integrity.reconcile(initial.runId), { code: 'STORE_RECONCILIATION_FAILED' });
	} finally { reopened.close(); }
});

test('rejects a missing manifest, malformed selection, or drifted capability before initializing', t => {
	const { store, runtime, route, writeHost, options } = setup(t);
	for (const input of [
		{ ...options, taskManifest: null },
		{ ...options, implementationSelection: null },
		{ ...options, implementationSelection: { ...options.implementationSelection, argv: ['vendor-cli'] } },
	]) assert.throws(() => runtime.initialize(input), { code: 'INVALID_INPUT' });
	writeHost({ ...route, maxCostCeilingMicrousd: route.maxCostCeilingMicrousd + 1 });
	assert.throws(() => runtime.initialize(options), error => error.metadata?.reason === 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED');
	assert.equal(store.hasRun(options.runId), false);
	assert.deepEqual(fs.readdirSync(runtime.artifactStore.artifactsDir), []);
});

test('cannot add, replace, strip, or authorize around the initialized route selection', t => {
	const { rootDir, store, runtime, route, options, now } = setup(t);
	const state = runtime.initialize(options);
	const auth = createDefaultAuthorizationEnvelope({
		rootDir, now: now(), runId: state.runId, approvedSpecHash: H, taskManifestHash: state.taskManifestHash,
		baseCommitSha: 'a'.repeat(40), allowedPackages: ['src'], allowedPathPrefixes: ['src'],
	});
	const pinned = { ...auth, schemaVersion: '2.0.0', implementationRouteId: route.routeId, implementationTransport: route.transport,
		implementationCostCeilingMicrousd: 100, implementationCredentialMode: route.credential.mode,
		implementationDataScope: { readablePaths: ['src/a.ts'], artifacts: [], checks: [] } };
	for (const candidate of [
		auth, { ...auth, schemaVersion: '2.0.0', implementationRouteId: null },
		{ ...pinned, implementationRouteId: 'other-route' }, { ...pinned, taskManifestHash: 'e'.repeat(64) },
	]) assert.throws(() => store.saveAuthorization(candidate), { code: 'AUTHORIZATION_INVALID' });
	assert.equal(store.getAuthorization(state.runId), null);
	assert.equal(store.saveAuthorization(pinned).implementationRouteId, route.routeId);
	const { implementationSelectionHash, ...withoutSelection } = state;
	const legacy = runtime.initialize({ runId: `${state.runId}-unpinned`, goal: options.goal, taskManifest: manifest });
	for (const [current, changed] of [
		[state, withoutSelection], [state, { ...state, implementationSelectionHash: 'e'.repeat(64) }],
		[state, { ...state, taskManifestHash: 'e'.repeat(64) }],
		[legacy, { ...legacy, implementationSelectionHash, repairAccountingVersion: '1.0.0' }],
	]) {
		const next = { ...changed, runtimeRevision: current.runtimeRevision + 1 };
		const event = createEvent({ eventType: 'DRAFT_CREATED', runId: current.runId, runtimeRevision: next.runtimeRevision,
			state: next, causalId: 'selection-change', now: now() });
		assert.throws(() => store.saveTransition(current.runtimeRevision, next, event), { code: 'INVALID_TRANSITION' });
		assert.deepEqual(store.getRun(current.runId), current);
	}
});
