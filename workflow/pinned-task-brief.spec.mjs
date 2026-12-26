import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { citationRule } from '../execution/ac-author-feedback.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { emptyDraft, hashTaskPlanProjection, sha256, validateRuntimeState, createEvent } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { H, TIME } from '../testing/quality-test-support.ts';
import { workspaceFixture } from '../testing/frozen-route-workspace-fixture.mjs';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { qualifyFixturePredecessor } from '../testing/registered-parent-closure-fixture.mjs';
import { taskManifestHash, approvedInputHash } from './specification.ts';
import { buildPinnedTaskBrief } from './pinned-task-brief.ts';

const COMPLETION = 'Declare complete only when every file that must exist is present at its declared path in the candidate, every file that must be absent is absent, and every assigned check has been run by its check ID.';
const NO_CASES = 'AC-06: Overview keeps the summary. Given a ready snapshot. Then the overview omits series.';
const WITH_CASE = 'AC-01: Value is visible. Given a value. Then it is visible. Cases: AC-01.1: Read value.';
const checkId = 'unit';
const newPath = 'src/new/value.ts';
const segment = 'a'.repeat(240);

function longContextPaths() {
	const head = Array.from({ length: 16 }, () => segment).join('/');
	const maxed = Array.from({ length: 15 }, (_, index) => `${head}/${segment.slice(0, -1)}${index.toString(16)}`);
	// A sixteenth 4096-character path makes the host profile 66338 bytes, over the 65536 cap.
	const filler = 'b'.repeat(240);
	const fitted = [segment, ...Array.from({ length: 12 }, () => filler), 'b'.repeat(161)].join('/');
	return [...maxed, fitted];
}

function bindManifest(input) {
	const tasks = input.plan.tasks.map(task => ({
		taskId: task.taskId, sliceId: task.sliceId, targetPackage: task.targetPackage,
		authoredPaths: task.authoredPaths, pathPrefixes: task.pathPrefixes, dependsOn: task.dependsOn,
		deliveryLayers: task.deliveryLayers, dependencyMutations: [], generatedOutputs: [],
		shadowPaths: { unhappy: 'Invalid input', timeout: 'Timeout', empty: 'Empty input', boundary: 'Maximum input' },
		verificationCommand: task.verificationCommand, generatorCommand: null, implementation: task.implementation,
	}));
	input.manifest = { schemaVersion: '2.0.0', slices: input.plan.slices, tasks };
	input.approval.taskManifestHash = input.plan.taskManifestHash = taskManifestHash(input.manifest);
	input.planDigest = hashTaskPlanProjection(input.plan);
}

function openBrief(t) {
	const paths = longContextPaths();
	const { rootDir, plan: baseline, auth, store: previous } = taskQualityFixture(t);
	const index = path.join(os.tmpdir(), `sdlc-brief-index-${process.pid}-${Date.now()}`);
	t.after(() => fs.rmSync(index, { force: true }));
	const git = (args, input) => execFileSync('git', args, {
		cwd: rootDir, input, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index },
	}).trim();
	git(['read-tree', 'HEAD']);
	const emptyBlob = git(['hash-object', '-w', '--stdin'], '');
	for (const rel of paths) git(['update-index', '--add', '--cacheinfo', `100644,${emptyBlob},${rel}`]);
	const baseCommitSha = git(['commit-tree', git(['write-tree']), '-p', 'HEAD', '-m', 'long context paths']);
	const plan = structuredClone(baseline);
	for (const task of plan.tasks) task.baseCommitSha = baseCommitSha;
	plan.baseCommitSha = baseCommitSha;
	const [producer, consumer] = plan.tasks;
	const declaration = edits => ({ schemaVersion: '1.0.0', edits, checkIds: [checkId] });
	producer.implementation = declaration([{ path: newPath, mode: 'create-text' }]);
	producer.authoredPaths = [newPath];
	consumer.implementation = declaration([
		{ path: newPath, mode: 'replace-text' }, { path: 'src/a.ts', mode: 'replace-text' }, { path: 'src/a.spec.mjs', mode: 'create-text' },
	]);
	consumer.authoredPaths = consumer.implementation.edits.map(edit => edit.path);
	consumer.pathPrefixes = ['src', segment];
	consumer.acceptanceCriteria = ['AC-01', 'AC-06'];
	plan.slices.find(slice => slice.sliceId === consumer.sliceId).acceptanceCriteria = ['AC-01', 'AC-06'];
	const visible = plan.evidenceObligations.find(item => item.obligationId === 'visible');
	plan.evidenceObligations = [...plan.evidenceObligations, {
		...visible, obligationId: 'overview', criterionId: 'AC-06', caseId: null,
		observableOutcome: 'Overview keeps the summary', setupAction: 'Read the overview',
		expectedResult: 'The overview omits series', testCases: [{ file: 'src/a.spec.mjs', caseKey: 'overview' }],
	}];
	const readablePaths = [...new Set([...plan.tasks.flatMap(task => task.authoredPaths), ...paths])].sort();
	const routeId = 'fixture-codex';
	const input = {
		rootDir, plan, now: new Date(TIME), criticProfiles: ['critic-review'],
		approval: { ...auth, baseCommitSha, schemaVersion: '2.0.0', allowedPackages: ['src', segment], allowedPathPrefixes: ['src', segment],
			implementationRouteId: routeId, implementationTransport: 'cli-segment', implementationCredentialMode: 'dedicated-api-key',
			implementationCostCeilingMicrousd: 100, implementationDataScope: { readablePaths, artifacts: [], checks: [{ checkId, maxOutputBytes: 512 }] } },
		capability: { routeId, profile: 'fixture-implementer', transport: 'cli-segment', runtimeDigest: H,
			credential: { mode: 'dedicated-api-key', slot: 'fixture' }, checkCommands: [{ checkId, argv: consumer.verificationCommand }],
			maxCostCeilingMicrousd: 100, dataScope: { readablePaths, checks: [{ checkId, maxOutputBytes: 512 }], artifactKinds: [] } },
	};
	input.draft = { ...emptyDraft('Visible values'), acceptanceCriteria: [WITH_CASE, NO_CASES] };
	bindManifest(input);
	const envelope = createDefaultAuthorizationEnvelope({
		...input.approval, approvedSpecHash: approvedInputHash(input.draft, input.approval.taskManifestHash),
		allowedPackages: input.approval.allowedPackages, allowedPathPrefixes: input.approval.allowedPathPrefixes,
		rootDir, now: input.now,
	});
	Object.assign(input.approval, envelope, {
		schemaVersion: '2.0.0', implementationRouteId: routeId, implementationTransport: 'cli-segment',
		implementationCredentialMode: 'dedicated-api-key', implementationCostCeilingMicrousd: 100,
		implementationDataScope: input.approval.implementationDataScope,
	});
	const fixture = workspaceFixture(t, input, previous);
	const governor = {
		assessImplementationRoute(request) {
			assert.deepEqual(request, { routeId, profile: 'fixture-implementer', runId: input.approval.runId, consumer: 'agent-sdlc' });
			return { schemaVersion: '1.0.0', eligible: true, reason: null, transport: 'cli-segment', policyVersion: '1.1.0',
				policyDigest: H, runtimeDigest: H, existingRunDeadlineAtMs: Date.parse(TIME) + 60_000,
				capabilities: { edits: ['create-text', 'replace-text'], verification: 'engine-check-id', accounting: 'estimated-segment-cost' },
				limits: { reservationMicrousd: 60, runMaxSegments: 3, runMaxCostMicrousd: 100, maxDurationMs: 1000, runMaxDurationMs: 3000, maxBridgeCalls: 10 } };
		},
		async registerImplementationRun(binding) {
			return { runId: binding.runId, digest: sha256(binding) };
		},
	};
	return fixture.node(fixture.store, { governor }).then(() => assert.fail('pinned dispatch must stay disabled'), error => {
		assert.equal(error.metadata?.reason, 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
		const runId = input.approval.runId;
		const instant = input.now;
		const store = new RuntimeStore(fixture.db);
		t.after(() => store.close());
		const stage = (state, to, eventType) => {
			const next = validateRuntimeState({ ...state, state: to, runtimeRevision: state.runtimeRevision + 1 });
			return store.saveTransition(state.runtimeRevision, next, createEvent({
				eventType, state: next, runId, runtimeRevision: next.runtimeRevision, causalId: eventType, now: instant,
			}));
		};
		const active = stage(fixture.frozen, 'EXECUTING_IMPLEMENTATION', 'WORKTREE_HYDRATED');
		const parentTreeSha = git(['rev-parse', `${baseCommitSha}^{tree}`]);
		store.updateTaskStatus(runId, producer.taskId, { status: 'in_progress', parentTreeSha });
		fs.mkdirSync(path.join(rootDir, 'src/new'), { recursive: true });
		fs.writeFileSync(path.join(rootDir, newPath), 'export const created = 1;\n');
		git(['add', '--', newPath]);
		const candidateTree = git(['write-tree']);
		const briefRuntime = {
			rootDir, runtimeStore: store, now: () => instant, gitCli: execFileSync,
			frozenRouteWorkspace: { governor },
			artifactStore: new ArtifactStore({ runtimeStore: store, artifactsDir: fixture.artifactsDir }),
		};
		const build = (taskId, tree, contextPaths) => buildPinnedTaskBrief(briefRuntime, active, { taskId, candidateTree: tree, contextPaths });
		const producerPacket = JSON.parse(build(producer.taskId, candidateTree).content);
		store.updateTaskStatus(runId, producer.taskId, { status: 'completed', targetTreeSha: candidateTree });
		store.updateTaskStatus(runId, consumer.taskId, { status: 'in_progress', parentTreeSha: candidateTree });
		qualifyFixturePredecessor({ runtime: briefRuntime, active, plan, parentTreeSha, candidateTree, outOfScope: parentTreeSha });
		const commit = (file, source) => {
			fs.writeFileSync(path.join(rootDir, file), source);
			git(['-c', 'core.autocrlf=false', 'add', '--', file]);
			const tree = git(['write-tree']);
			git(['read-tree', candidateTree]);
			return tree;
		};
		return { producerPacket, build, consumer, candidateTree, commit, paths, git };
	});
}

test('@ac AC-01 the pinned brief carries standing rules and byteLength without reading file text', async t => {
	const { producerPacket, build, consumer, candidateTree, git } = await openBrief(t);
	assert.equal(producerPacket.standingRules.citation, '');
	const packet = JSON.parse(build(consumer.taskId, candidateTree).content);
	const entry = packet.files.find(file => file.path === 'src/a.ts');
	const absent = packet.files.find(file => file.path === 'src/a.spec.mjs');
	assert.equal(entry.blobSha, git(['rev-parse', `${candidateTree}:src/a.ts`]));
	assert.equal(entry.byteLength, Buffer.byteLength('export const value = 1;\n'));
	assert.equal(packet.standingRules.completion, COMPLETION);
	assert.equal(packet.standingRules.citation, citationRule(packet.specification.acceptanceCriteria));
	assert.deepEqual(absent, { path: 'src/a.spec.mjs', state: 'absent' });
	assert.equal(Object.hasOwn(absent, 'byteLength'), false);
	assert.match(packet.standingRules.citation, /AC-06 has no cases\./);
	assert.match(packet.standingRules.citation, /Do not add @case/);
});

test('@ac AC-04 indexed file text keeps the byte length and drops the body', async t => {
	const { build, consumer, candidateTree, commit, paths } = await openBrief(t);
	assert.equal(paths.length, 16);
	assert.equal(paths.filter(file => file.length === 4096).length, 15);
	assert.equal(paths.filter(file => file.length === 3294).length, 1);
	assert.equal(paths.every(file => ExactImplementationPathSchema.safeParse(file).success), true);
	const indexed = JSON.parse(build(consumer.taskId, commit('src/a.ts', 'x'.repeat(65536))).content);
	const body = indexed.files.find(file => file.path === 'src/a.ts');
	assert.equal(body.byteLength, 65536);
	assert.equal(Object.hasOwn(body, 'content'), false);
	const exactText = 'export const text = "e\u0301";\r\n';
	const exact = JSON.parse(build(consumer.taskId, commit('src/a.ts', exactText)).content);
	assert.equal(exact.files.find(file => file.path === 'src/a.ts').byteLength, Buffer.byteLength(exactText));
	assert.throws(() => build(consumer.taskId, commit('src/a.ts', `// Authorization: Bearer ${'a'.repeat(24)}\n`)), { code: 'INVALID_CONTRACT' });
	assert.throws(() => build(consumer.taskId, candidateTree, paths), error => error.code === 'INPUT_OVERSIZED');
});
