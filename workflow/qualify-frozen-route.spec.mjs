import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createImplementationGovernor } from '@evelbulgroz/model-usage-govenor';
import { enabledFakePolicy, writePolicy } from '@evelbulgroz/model-usage-govenor/test-support';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { hashTaskPlanProjection, sha256, validateTaskManifest } from '../policy/contracts.ts';
import { TaskManifestSchema } from '../policy/contracts/planning-schema.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { H, TIME } from '../testing/quality-test-support.ts';
import { workspaceFixture } from '../testing/frozen-route-workspace-fixture.mjs';
import { verifyRegisteredApiAuthority } from '../testing/registered-api-fixture.mjs';
import { configurePinnedEvidencePlan, exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { nativeCodex, prepareNativeCodexRehearsal } from '../testing/native-codex-rehearsal.mjs';
import { bindNativeEvidence, bindQualityFixture, nativePnpm, pinnedPreflightFixture,
	preflightCases, prepareNativeBase, useWallClock } from '../testing/pinned-preflight-fixture.mjs';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { authorizeFrozenRouteRegistration } from './frozen-route-registration.ts';
import { verifyRegisteredCliBridge } from '../testing/registered-cli-bridge-fixture.mjs';
import { verifyTaskSegmentHandoff } from '../testing/registered-codex-handoff-fixture.mjs';
import { qualifyFrozenImplementationRoute } from './qualify-frozen-route.ts';
import { createRouteBaseTree } from './route-base-tree.ts';
import { taskManifestHash } from './specification.ts';

const checkId = 'unit';
const newPath = 'src/new/value.ts';
const declaration = edits => ({ schemaVersion: '1.0.0', edits, checkIds: [checkId] });
const create = path => ({ path, mode: 'create-text' });
const replace = path => ({ path, mode: 'replace-text' });
const reason = expected => error => error.metadata?.reason === expected;

function bindManifest(input) {
	const { plan } = input;
	const tasks = plan.tasks.map(task => ({
		taskId: task.taskId, sliceId: task.sliceId, targetPackage: task.targetPackage,
		authoredPaths: task.authoredPaths, pathPrefixes: task.pathPrefixes, dependsOn: task.dependsOn,
		deliveryLayers: task.deliveryLayers, dependencyMutations: [], generatedOutputs: [],
		shadowPaths: { unhappy: 'Invalid input', timeout: 'Timeout', empty: 'Empty input', boundary: 'Maximum input' },
		verificationCommand: task.verificationCommand, generatorCommand: null, implementation: task.implementation,
	}));
	input.manifest = { schemaVersion: '2.0.0', slices: plan.slices, tasks };
	input.approval.taskManifestHash = plan.taskManifestHash = taskManifestHash(input.manifest);
	input.planDigest = hashTaskPlanProjection(plan);
	return input;
}

function setup(t, configure = () => {}, native = false) {
	const { rootDir, plan: baseline, auth, store } = taskQualityFixture(t, { prepareBase: native ? prepareNativeBase : undefined });
	const plan = structuredClone(baseline);
	const [producer, consumer] = plan.tasks;
	producer.implementation = declaration([create(newPath)]);
	producer.authoredPaths = [newPath];
	consumer.implementation = declaration([replace(newPath), replace('src/a.ts'), create('src/a.spec.mjs')]);
	consumer.authoredPaths = consumer.implementation.edits.map(edit => edit.path);
	configure(plan);
	const maxOutputBytes = native ? 4096 : 512;
	const argv = native ? (plan.tasks[0].verificationCommand = ['pnpm', 'run', 'test:unit']) : consumer.verificationCommand;
	const checks = [{ checkId, maxOutputBytes }];
	const readablePaths = [...new Set(plan.tasks.flatMap(task => task.authoredPaths))].sort();
	const routeId = 'fixture-codex';
	const implementationTransport = 'cli-segment';
	const implementationCredentialMode = 'dedicated-api-key';
	const approval = { ...auth, schemaVersion: '2.0.0', implementationRouteId: routeId, implementationTransport,
		implementationCredentialMode, implementationCostCeilingMicrousd: 100,
		implementationDataScope: { readablePaths, artifacts: [], checks } };
	const capability = { routeId, profile: 'fixture-implementer', transport: implementationTransport,
		runtimeDigest: H, credential: { mode: implementationCredentialMode, slot: 'fixture' },
		checkCommands: [{ checkId, argv }],
		maxCostCeilingMicrousd: 100, dataScope: { readablePaths, checks, artifactKinds: [] } };
	const configuredChecks = new Map([[checkId, { argv, maxOutputBytes }]]);
	const assessment = { schemaVersion: '1.0.0', eligible: true, reason: null, transport: implementationTransport,
		policyVersion: '1.1.0', policyDigest: H, runtimeDigest: H, existingRunDeadlineAtMs: Date.parse(TIME) + 60_000,
		capabilities: { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'estimated-segment-cost' },
		limits: { reservationMicrousd: 60, runMaxSegments: 3, runMaxCostMicrousd: 100,
			maxDurationMs: 1000, runMaxDurationMs: 3000, maxBridgeCalls: 10 } };
	const input = bindManifest({ rootDir, plan, approval, capability, configuredChecks, now: new Date(TIME),
		assess: request => {
			assert.deepEqual(request, { routeId, profile: capability.profile, runId: approval.runId, consumer: 'agent-sdlc' });
			return assessment;
		}, criticProfiles: ['critic-review'] });
	return { input, assessment, store };
}

test('whole-DAG qualification reports nominal reservations for dependent replacements', t => {
	const { input, assessment } = setup(t);
	const repo = input.rootDir;
	fs.writeFileSync(path.join(repo, 'src/a.ts'), Buffer.from([0]));
	const qualified = qualifyFrozenImplementationRoute(input);
	assert.deepEqual(qualified.segmentFloor, {
		firstAttempts: 2, nominalReservationsMicrousd: 120, additionalSegmentSlots: 1, nominalHeadroomMicrousd: 0,
	});
	assert.equal(qualified.binding.deadlineAtMs, assessment.existingRunDeadlineAtMs);
	assert.equal(qualified.binding.planDigest, input.planDigest);
	assert.equal(fs.existsSync(path.join(repo, newPath)), false);
});

test('qualifies the API route using the real offline governor assessment', t => {
	const { input } = setup(t);
	const routeId = 'openai-compatible-quality';
	const profile = 'agent-sdlc-default';
	const policy = enabledFakePolicy();
	policy.routes.find(route => route.id === routeId).enabled = true;
	const governor = createImplementationGovernor({
		stateRoot: path.join(input.rootDir, 'governor'), policyPath: writePolicy(input.rootDir, policy),
		localPolicyPath: null, machineLocalPolicyPath: null, now: () => input.now,
		authorizeRun: () => false, authorizeTask: () => false, authorizeRecovery: () => false,
	});
	const assess = governor.assessImplementationRoute;
	const assessment = assess({ consumer: 'agent-sdlc', routeId, profile, runId: input.approval.runId });
	assert.equal(assessment.eligible, true);
	const qualified = qualifyFrozenImplementationRoute({
		...input, assess,
		approval: { ...input.approval, implementationRouteId: routeId, implementationTransport: 'api-call' },
		capability: { ...input.capability, routeId, profile, transport: 'api-call', runtimeDigest: assessment.runtimeDigest },
	});
	assert.equal(qualified.segmentFloor, null);
	assert.equal(qualified.binding.policyDigest, assessment.policyDigest);
	assert.equal(qualified.binding.runtimeDigest, assessment.runtimeDigest);
});

test('registered API admission requires exact durable task or independent reviewer authority', async t => {
	const { input, store } = setup(t);
	await verifyRegisteredApiAuthority(t, input, store);
});

test('a registered CLI bridge publishes scoped edits and a reopened store can only drain it', async t => {
	const { input, store: previous } = setup(t);
	await verifyRegisteredCliBridge(t, input, previous, newPath);
});

for (const scenario of ['closed', 'empty', 'wrong-drain', 'lost', 'failed-check', 'aborted-check']) {
	test(`governed segment handoff and independent verification fail closed (${scenario})`, async t => {
		const { input, store } = setup(t);
		await verifyTaskSegmentHandoff(t, input, store, newPath, scenario);
	});
}

for (const interrupted of [false, true]) {
	test(`ordinary graph stages one Codex candidate without replaying dispatch (${interrupted ? 'interrupted' : 'verified'})`, async t => {
		const { input, store } = setup(t);
		await exercisePinnedCodexGraph(t, input, store, newPath, { interrupted });
	});
}

for (const acceptance of [undefined, 'none']) test(`ordinary shell watch stops before QA (${acceptance ?? 'command only'})`, async t => {
	const { input, store } = setup(t);
	useWallClock(input);
	await exercisePinnedCodexGraph(t, input, store, newPath, { shell: true, acceptance });
});

for (const scenario of ['passed', 'wrong-source', 'empty', 'mutated-source', 'timeout', 'rollback', 'slice-failed',
	'qa-pass', 'qa-same-vendor', 'qa-rejected', 'qa-lost', 'qa-reopen']) {
	test(`ordinary pinned workflow qualifies exact slice evidence and review (${scenario})`, async t => {
		const qa = scenario.startsWith('qa-') ? scenario.slice(3) : undefined;
		const acceptance = qa ? 'passed' : scenario;
		const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create,
			['passed', 'slice-failed'].includes(acceptance)));
		bindQualityFixture(input);
		const shell = ['passed', 'qa-pass', 'qa-same-vendor'].includes(scenario);
		if (shell) useWallClock(input);
		await exercisePinnedCodexGraph(t, input, store, newPath, { acceptance, shell, qa });
	});
}

for (const scenario of preflightCases) {
	const native = scenario.startsWith('native');
	const codex = scenario.includes('codex');
	test(`ordinary shell qualifies preflight (${scenario})`, { skip: native && (!nativePnpm || codex && !nativeCodex) }, async t => {
		const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create, true), native);
		if (native) bindManifest(bindNativeEvidence(input));
		bindQualityFixture(input);
		const preflight = pinnedPreflightFixture(input, newPath, scenario);
		const rehearsal = codex ? await prepareNativeCodexRehearsal(t, input, newPath, scenario) : null;
		if (!preflight.error) useWallClock(input);
		await exercisePinnedCodexGraph(t, input, store, newPath, { qa: 'pass', acceptance: 'passed', shell: !preflight.error, preflight, rehearsal });
		rehearsal?.assertPassed();
	});
}

test('frozen registration replays without a workspace', async t => {
	const { input, store: previous } = setup(t);
	const routeId = 'openai-compatible-quality';
	const profile = input.capability.profile;
	const policy = enabledFakePolicy();
	policy.routes.find(route => route.id === routeId).enabled = true;
	policy.profiles[profile] = structuredClone(policy.profiles['agent-sdlc-default']);
	let fixture;
	let store;
	const governor = createImplementationGovernor({
		stateRoot: path.join(input.rootDir, 'governor'), policyPath: writePolicy(input.rootDir, policy),
		localPolicyPath: null, machineLocalPolicyPath: null, now: () => input.now, ledgerWrites: 'readers-upgraded',
		authorizeRun: binding => authorizeFrozenRouteRegistration(store, fixture.frozen, binding, input.now),
		authorizeTask: () => false, authorizeRecovery: () => false,
	});
	const { runtimeDigest } = governor.assessImplementationRoute({ consumer: 'agent-sdlc', routeId, profile });
	Object.assign(input.approval, { implementationRouteId: routeId, implementationTransport: 'api-call' });
	Object.assign(input.capability, { routeId, transport: 'api-call', runtimeDigest });
	fixture = workspaceFixture(t, input, previous);
	store = fixture.store;
	const lost = new Error('registration response lost');
	let ref;
	await assert.rejects(fixture.node(store, {
		governor: {
			...governor,
			registerImplementationRun: async binding => {
				ref = await governor.registerImplementationRun(binding);
				throw lost;
			},
		},
	}), lost);
	assert.deepEqual(fixture.registrationEvents(store).map(event => event.eventType), ['IMPLEMENTATION_REGISTRATION_INTENDED']);
	const reopened = new RuntimeStore(fixture.db);
	try {
		store = reopened;
		await assert.rejects(fixture.node(store, {
			governor: { ...governor, assessImplementationRoute: () => assert.fail('an exact replay must not reassess') },
		}), reason('IMPLEMENTATION_ROUTE_DISPATCH_DISABLED'));
		assert.deepEqual(fixture.registrationEvents(store).map(event => event.eventType),
			['IMPLEMENTATION_REGISTRATION_INTENDED', 'IMPLEMENTATION_REGISTRATION_COMPLETED']);
		assert.deepEqual(fixture.registrationEvents(store)[1].payload, ref);
		assert.equal(store.getRun(fixture.frozen.runId).state, 'PREPARING_WORKSPACE');
	} finally { reopened.close(); }
});

test('frozen registration rejects missing approval, drift and unsupported tasks', async t => {
	const { input, store: previous, assessment } = setup(t, plan => {
		plan.tasks[1].generatorCommand = ['pnpm', 'generate'];
	});
	const fixture = workspaceFixture(t, input, previous, { accepted: true });
	const { node, store } = fixture;
	let assessments = 0;
	const governor = {
		assessImplementationRoute: () => { assessments++; return assessment; },
		registerImplementationRun: async () => assert.fail('ineligible work must not register'),
	};
	const unapproved = setup(t);
	const noReceipt = workspaceFixture(t, unapproved.input, unapproved.store, { withReceipt: false });
	await assert.rejects(async () => noReceipt.node(noReceipt.store, { governor }), /No matching pinned operator approval receipt/);
	fixture.writeCapability({ ...input.capability, checkCommands: [{ checkId, argv: ['pnpm', 'run', 'test:unit'] }] });
	await assert.rejects(node(store, { governor }), reason('IMPLEMENTATION_ROUTE_SELECTION_CHANGED'));
	assert.equal(assessments, 0);
	fixture.writeCapability(input.capability);
	const manifestBytes = fs.readFileSync(fixture.manifestFile);
	fs.writeFileSync(fixture.manifestFile, '{}\n');
	await assert.rejects(node(store, { governor }), { code: 'INVALID_CONTRACT' });
	assert.equal(assessments, 0);
	fs.writeFileSync(fixture.manifestFile, manifestBytes);
	await assert.rejects(node(store, { governor }), reason('UNSUPPORTED_TASK_MUTATION'));
	assert.equal(assessments, 1);
	assert.deepEqual(fixture.registrationEvents(store), []);
	await assert.rejects(node(store), /cannot enter the unpinned implementation workflow/);
});

test('rejects a stale declaration, unordered overlapping edits, and unsupported last-task operations', t => {
	const { input } = setup(t);
	const changed = structuredClone(input.plan);
	changed.tasks[0].implementation.edits[0].mode = 'replace-text';
	const changedDigest = hashTaskPlanProjection(changed);
	assert.notEqual(changedDigest, input.planDigest);
	assert.throws(() => qualifyFrozenImplementationRoute({ ...input, plan: changed, planDigest: changedDigest }),
		reason('FROZEN_EDIT_DECLARATION_CHANGED'));

	input.plan.tasks[1].dependsOn = [];
	bindManifest(input);
	assert.throws(() => qualifyFrozenImplementationRoute(input), reason('UNORDERED_EDIT_PRODUCERS'));
	input.plan.tasks[1].dependsOn = [input.plan.tasks[0].taskId];
	input.plan.tasks[1].generatorCommand = ['pnpm', 'generate'];
	input.planDigest = hashTaskPlanProjection(input.plan);
	assert.throws(() => qualifyFrozenImplementationRoute(input), reason('UNSUPPORTED_TASK_MUTATION'));
});

test('rejects an ancestor edit collision and a replacement with no producer or base blob', t => {
	const configure = file => plan => {
		plan.tasks[0].authoredPaths = [file];
		plan.tasks[0].implementation = declaration([create(file)]);
	};
	assert.throws(() => qualifyFrozenImplementationRoute(setup(t, configure('src/new')).input), reason('EDIT_PATH_COLLISION'));
	assert.throws(() => qualifyFrozenImplementationRoute(setup(t, configure('src/unrelated.ts')).input),
		reason('REPLACE_TARGET_NOT_SUPPORTED_TEXT'));
});

test('rejects missing evidence for checks, drifted runtime, unknown limits, and insufficient first-attempt capacity', t => {
	const { input, assessment } = setup(t);
	const qualify = overrides => qualifyFrozenImplementationRoute({ ...input, ...overrides });
	assert.throws(() => qualify({ configuredChecks: new Map() }), reason('CHECK_NOT_APPROVED'));
	assert.throws(() => qualify({ configuredChecks: new Map([[checkId, { argv: ['pnpm', 'unrelated'], maxOutputBytes: 512 }]]) }),
		reason('TASK_VERIFICATION_NOT_DECLARED'));
	const assess = overrides => () => ({ ...assessment, ...overrides });
	assert.throws(() => qualify({ assess: assess({ runtimeDigest: 'f'.repeat(64) }) }), reason('GOVERNOR_ROUTE_NOT_ELIGIBLE'));
	assert.throws(() => qualify({ assess: assess({ limits: null }) }), reason('SEGMENT_LIMITS_UNKNOWN'));
	assert.throws(() => qualify({ assess: assess({ limits: { ...assessment.limits, runMaxSegments: 1 } }) }),
		reason('PLAN_EXCEEDS_SEGMENT_LIMIT'));
	assert.throws(() => qualify({ assess: assess({ limits: { ...assessment.limits, reservationMicrousd: 101 } }) }),
		reason('FIRST_SEGMENT_RESERVATION_EXCEEDS_CEILING'));
	assert.throws(() => qualify({ now: new Date(assessment.existingRunDeadlineAtMs) }), { code: 'AUTHORIZATION_EXPIRED' });
});

test('validates exact manifest declarations and restores them unchanged from the persisted plan', t => {
	const { input, store } = setup(t);
	const { manifest, plan, planDigest } = input;
	const legacy = { ...manifest, schemaVersion: '1.0.0', tasks: manifest.tasks.map(({ implementation, ...task }) => task) };
	assert.deepEqual(validateTaskManifest(legacy), legacy);
	assert.throws(() => validateTaskManifest({ ...manifest, schemaVersion: '1.0.0' }), /unknown field 'implementation'/);
	for (const implementation of [undefined, null, declaration([]), declaration([create('src/other')]),
		declaration([create('../escape')]), { ...manifest.tasks[0].implementation, checkIds: [] }]) {
		const invalid = { ...manifest, tasks: [{ ...manifest.tasks[0], implementation }, manifest.tasks[1]] };
		assert.throws(() => validateTaskManifest(invalid), /implementation/);
		assert.equal(TaskManifestSchema.safeParse(invalid).success, false);
	}
	assert.equal(TaskManifestSchema.safeParse(manifest).success, true);
	const db = path.join(liveRunRoot(input.rootDir), plan.runId, 'runtime.sqlite');
	const policyHash = 'f'.repeat(64);
	assert.equal(store.getTaskPlan(plan.runId).tasks[0].implementation, undefined);
	store.saveTaskPlan(plan, policyHash);
	const reader = new RuntimeStore(db);
	try {
		const loaded = reader.getTaskPlanForPolicy(plan.runId, policyHash);
		assert.equal(hashTaskPlanProjection(loaded), planDigest);
		assert.deepEqual(loaded.tasks.map(task => task.implementation), plan.tasks.map(task => task.implementation));
	} finally { reader.close(); }
});

test('base-tree probes classify immutable entries and fail closed on Git errors', t => {
	const { input } = setup(t);
	const { rootDir } = input;
	const git = (...args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' }).trim();
	const base = input.approval.baseCommitSha;
	fs.writeFileSync(path.join(rootDir, 'src/binary.dat'), Buffer.from([1, 0, 3]));
	fs.writeFileSync(path.join(rootDir, 'src/invalid.dat'), Buffer.from([0xfe]));
	fs.writeFileSync(path.join(rootDir, 'src/large.txt'), 'x'.repeat(PACKET_MAX_BYTES + 1));
	fs.writeFileSync(path.join(rootDir, 'src/empty.txt'), '');
	fs.symlinkSync('a.ts', path.join(rootDir, 'src/link'));
	git('add', 'src');
	git('update-index', '--add', '--cacheinfo', `160000,${base},src/submodule`);
	git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture entries');
	const commit = git('rev-parse', 'HEAD');
	const probe = createRouteBaseTree(rootDir, commit);
	for (const [file, kind] of [
		['src', 'directory'], ['src/a.ts', 'text'], ['src/empty.txt', 'text'], ['src/missing', 'absent'],
		['src/binary.dat', 'non-text'], ['src/invalid.dat', 'non-text'], ['src/large.txt', 'oversize'],
		['src/link', 'unsupported'], ['src/submodule', 'unsupported'],
	]) assert.equal(probe(file), kind, file);
	assert.equal(createRouteBaseTree(rootDir, base)('src/binary.dat'), 'absent');
	assert.throws(() => createRouteBaseTree(rootDir, '0'.repeat(40)), reason('BASE_NOT_COMMIT'));
	const failingProbe = createRouteBaseTree(rootDir, commit, (_, args) => {
		if (args.includes('ls-tree')) throw new Error('Git read failed');
		return Buffer.from('commit\n');
	});
	assert.throws(() => failingProbe('src/a.ts'), reason('BASE_TREE_UNREADABLE'));
});
