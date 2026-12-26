import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assessReservation, createImplementationGovernor, executeOperation } from '@evelbulgroz/model-usage-govenor';
import { FakeModelAdapter } from '@evelbulgroz/model-usage-govenor/adapters/fake';
import { baseRequest, enabledFakePolicy, writePolicy } from '@evelbulgroz/model-usage-govenor/test-support';
import { RepositoryModelGovernor } from '../adapters/model-governor.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { repairTotals } from '../persistence/implementation-attempts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { createEvent, emptyDraft, sha256, validateRuntimeState } from '../policy/contracts.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { authorizeFrozenRouteRegistration } from '../workflow/frozen-route-registration.ts';
import { SdlcWorkflowRuntime } from '../workflow/graph.ts';
import { createExecuteReviewerNode } from '../workflow/nodes/review-qa.ts';
import { createRegisteredCandidateToolPort } from '../workflow/pinned-candidate-tools.ts';
import { buildPinnedTaskBrief, COMPLETION_SENTENCE } from '../workflow/pinned-task-brief.ts';
import { approvedInputHash } from '../workflow/specification.ts';
import {
	admitFirstPinnedImplementationApi, authorizeRegisteredApiOperation, preparePinnedImplementationApi, preparePinnedReviewerApi,
} from '../workflow/pinned-api-authority.ts';
import { workspaceFixture } from './frozen-route-workspace-fixture.mjs';
import { verifyCandidatePublication } from './registered-candidate-publication-fixture.mjs';
import { qualifyFixturePredecessor } from './registered-parent-closure-fixture.mjs';

export async function verifyRegisteredApiAuthority(t, input, previous) {
	const routeId = 'openai-compatible-quality';
	const reviewerRoute = 'fake-governed';
	const reviewerProfile = 'agent-sdlc-default';
	const profile = input.capability.profile;
	const runId = input.approval.runId;
	const instant = input.now;
	const policy = enabledFakePolicy();
	policy.routes.find(route => route.id === routeId).enabled = true;
	Object.assign(policy.routes.find(route => route.id === reviewerRoute).limits, {
		maxPromptTokens: 32_768, maxCompletionTokens: 16_000, maxTotalTokens: 48_768,
	});
	policy.profiles[profile] = { ...policy.profiles[reviewerProfile], routeIds: [routeId] };
	policy.profiles[reviewerProfile].routeIds = [reviewerRoute];
	const response = { status: 'succeeded', output: { ok: true }, usage: { promptTokens: 1, completionTokens: 1, source: 'provider' } };
	const api = new FakeModelAdapter(routeId, [response]);
	const reviewer = new FakeModelAdapter(reviewerRoute, [{ ...response, output: { status: 'PASS', findings: [] } }]);
	const options = {
		stateRoot: path.join(input.rootDir, 'governor'), policyPath: writePolicy(input.rootDir, policy),
		localPolicyPath: null, machineLocalPolicyPath: null, now: () => instant, ledgerWrites: 'readers-upgraded',
		adapters: new Map([[api.routeId, api], [reviewer.routeId, reviewer]]),
	};
	let fixture;
	const governor = createImplementationGovernor({ ...options,
		authorizeRun: binding => authorizeFrozenRouteRegistration(fixture.store, fixture.frozen, binding, instant),
		authorizeTask: () => false, authorizeRecovery: () => false,
	});
	const { runtimeDigest } = governor.assessImplementationRoute({ consumer: 'agent-sdlc', routeId, profile });
	input.draft = { ...emptyDraft('Visible values'), acceptanceCriteria: [
		'AC-01: Value is visible. Given a value. Then it is visible. Cases: AC-01.1: Read value.',
		'AC-02: Unrelated output. Given another input. Then another output appears.',
	] };
	const approval = createDefaultAuthorizationEnvelope({
		...input.approval, approvedSpecHash: approvedInputHash(input.draft, input.approval.taskManifestHash),
		rootDir: input.rootDir, now: instant,
	});
	Object.assign(input.approval, approval, { schemaVersion: '2.0.0', implementationRouteId: routeId, implementationTransport: 'api-call',
		implementationCostCeilingMicrousd: 100_000 });
	Object.assign(input.capability, { routeId, transport: 'api-call', runtimeDigest, maxCostCeilingMicrousd: 100_000 });
	input.criticProfiles = [reviewerProfile];
	fixture = workspaceFixture(t, input, previous);
	await assert.rejects(fixture.node(fixture.store, { governor }),
		error => error.metadata?.reason === 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
	const { frozen, db } = fixture;
	const taskId = input.plan.tasks[0].taskId;
	const store = new RuntimeStore(db);
	t.after(() => store.close());
	const stage = (state, to, eventType, updates = {}) => {
		const next = validateRuntimeState({ ...state, ...updates, state: to, runtimeRevision: state.runtimeRevision + 1 });
		return store.saveTransition(state.runtimeRevision, next, createEvent({
			eventType, state: next, runId, runtimeRevision: next.runtimeRevision, causalId: eventType, now: instant,
		}));
	};
	const active = stage(frozen, 'EXECUTING_IMPLEMENTATION', 'WORKTREE_HYDRATED');
	const candidatePath = input.plan.tasks[0].authoredPaths[0];
	const git = args => execFileSync('git', args, { cwd: input.rootDir, encoding: 'utf8' }).trim();
	const parentTreeSha = git(['rev-parse', `${input.approval.baseCommitSha}^{tree}`]);
	store.updateTaskStatus(runId, taskId, { status: 'in_progress', parentTreeSha });
	fs.mkdirSync(path.dirname(path.join(input.rootDir, candidatePath)), { recursive: true });
	fs.writeFileSync(path.join(input.rootDir, candidatePath), 'export const reviewFixture = 1;\n');
	git(['add', '--', candidatePath]);
	const candidateTree = git(['write-tree']);
	const context = { attemptId: 'attempt-one', candidateTree };
	const briefRuntime = {
		rootDir: input.rootDir, runtimeStore: store, now: () => instant, gitCli: execFileSync,
		frozenRouteWorkspace: { governor },
		artifactStore: new ArtifactStore({ runtimeStore: store, artifactsDir: fixture.artifactsDir }),
	};
	const brief = buildPinnedTaskBrief(briefRuntime, active, { taskId, candidateTree });
	const raw = baseRequest({ runId, operationId: 'implementation-one',
		prompt: brief.content,
		attribution: { taskId, nodeId: 'minimal-executor', roleId: 'implementer', generation: 0, nodeAttempt: 1, phase: 'implementation' },
		routingConstraints: { preferredRouteIds: [reviewerRoute] } });
	const deny = { code: 'OPERATION_NOT_PERMITTED' };
	const denial = error => error.metadata?.reason === 'implementation-authority';
	assert.throws(() => preparePinnedImplementationApi(store, active, raw, context, instant), deny);
	assert.throws(() => preparePinnedReviewerApi(store, active, raw, instant), deny);
	const reopened = new RuntimeStore(db);
	t.after(() => reopened.close());
	const dispatch = { ...options, authorizeImplementationApi: request => authorizeRegisteredApiOperation(reopened, request, instant) };
	const assessmentGovernor = new RepositoryModelGovernor({ executeOptions: dispatch, assessReservation: (request, opts) => {
		assert.equal(opts.authorizeImplementationApi, undefined);
		return assessReservation(request, opts);
	} });
	let scopedAuthority;
	const admission = {
		attemptId: context.attemptId, observeCandidateTree: () => candidateTree, now: () => instant, rootDir: input.rootDir, brief,
		async assess(request, authorizeAssessment) {
			scopedAuthority = () => authorizeAssessment(request);
			assert.equal(authorizeAssessment({ ...request, prompt: 'Different input.' }), false);
			await assert.rejects(executeOperation(request, dispatch), denial);
			return assessmentGovernor.assessRegisteredImplementation(request, authorizeAssessment);
		},
	};
	const noClaim = () => assert.deepEqual(repairTotals(reopened, runId, taskId), { attempts: 0, debits: 0 });
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, { ...raw, prompt: 'Task brief was omitted.' }, admission), deny);
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, { ...admission, brief: { ...brief } }), deny);
	const profilePath = path.join(input.rootDir, '.agents/sdlc-host.json');
	const host = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	try {
		fs.writeFileSync(profilePath, JSON.stringify({ ...host, policy: { ...host.policy, secretPaths: ['src/not-shared.ts'] } }));
		await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, admission), deny);
	} finally { fs.writeFileSync(profilePath, JSON.stringify(host)); }
	noClaim();
	const sibling = 'src/undeclared.ts';
	fs.writeFileSync(path.join(input.rootDir, sibling), 'export const undeclared = true;\n');
	git(['add', '--', sibling]);
	const outOfScope = git(['write-tree']);
	git(['read-tree', candidateTree]);
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, {
		...admission, observeCandidateTree: () => outOfScope, assess: async () => assert.fail('Out-of-scope tree reached assessment'),
	}), error => error.metadata?.reason === 'CANDIDATE_CHANGE_NOT_DECLARED');
	noClaim();
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, {
		...admission, assess: async () => ({ fits: true }),
	}), deny);
	noClaim();
	let probes = 0;
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, {
		...admission, observeCandidateTree: () => ++probes === 1 ? candidateTree : input.approval.baseCommitSha,
	}), deny);
	assert.equal(scopedAuthority(), false);
	noClaim();
	try {
		await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, {
			...admission, async assess(...args) {
				const result = await admission.assess(...args);
				fixture.writeCapability({ ...input.capability, maxCostCeilingMicrousd: input.capability.maxCostCeilingMicrousd + 1 });
				return result;
			},
		}), deny);
		noClaim();
	} finally { fixture.writeCapability(input.capability); }
	const appendEvent = store.appendEvent;
	const lostIntent = new Error('injected intent persistence failure');
	store.appendEvent = () => { throw lostIntent; };
	try {
		await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, admission), lostIntent);
	} finally {
		store.appendEvent = appendEvent;
	}
	noClaim();
	const staged = await admitFirstPinnedImplementationApi(store, active, raw, admission);
	assert.equal(staged.disposition, 'recorded');
	assert.equal(staged.request.routingConstraints.exactRouteId, routeId);
	assert.equal(staged.request.profile, profile);
	assert.equal(staged.request.implementationAttempt.phase, 'implementation');
	await assert.rejects(assessmentGovernor.assessRegisteredImplementation(staged.request, scopedAuthority),
		error => denial(error) && dispatch.authorizeImplementationApi(staged.request));
	await assert.rejects(executeOperation(staged.request, {
		...dispatch, authorizeImplementationApi: undefined, authorizeImplementationApiAssessment: () => true,
	}), denial);
	assert.equal(scopedAuthority(), false);
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, raw, admission), deny);
	assert.equal(preparePinnedImplementationApi(store, active, raw, context, instant).disposition, 'already-recorded');
	assert.throws(() => preparePinnedImplementationApi(store, active, { ...raw, operationId: 'without-admission' }, context, instant), deny);
	assert.throws(() => preparePinnedImplementationApi(store, active, { ...raw, prompt: 'Different input.' }, context, instant), deny);
	await assert.rejects(assessReservation({ ...staged.request, prompt: 'Different input.' }, dispatch), denial);
	await assert.rejects(executeOperation(raw, dispatch), denial);
	store.updateTaskStatus(runId, taskId, { parentTreeSha: candidateTree });
	await assert.rejects(executeOperation(staged.request, dispatch), denial);
	store.updateTaskStatus(runId, taskId, { parentTreeSha });
	assert.equal(api.callCount, 0);
	assert.equal((await executeOperation(staged.request, dispatch)).route.routeId, routeId);
	assert.equal(api.callCount, 1);
	assert.equal(authorizeRegisteredApiOperation(reopened, staged.request, new Date(staged.request.implementationAttempt.deadlineAtMs)), false);
	const retryId = 'attempt-two';
	const promptBlocks = ['Use the frozen task brief.', brief.content];
	const retryRequest = { ...raw, operationId: 'implementation-two', promptBlocks, prompt: promptBlocks.join('\n') };
	const unavailable = new Error('assessment unavailable');
	await assert.rejects(admitFirstPinnedImplementationApi(store, active, retryRequest, {
		...admission, attemptId: retryId, assess: async () => { throw unavailable; },
	}), unavailable);
	assert.deepEqual(repairTotals(reopened, runId, taskId), { attempts: 1, debits: 0 });
	const repair = await admitFirstPinnedImplementationApi(store, active, retryRequest, { ...admission, attemptId: retryId });
	assert.equal(authorizeRegisteredApiOperation(reopened, staged.request, instant), false);
	assert.deepEqual(repairTotals(reopened, runId, taskId), { attempts: 2, debits: 1 });
	assert.equal(repair.request.implementationAttempt.phase, 'repair');
	assert.equal(authorizeRegisteredApiOperation(reopened, repair.request, instant), true);

	const nextTaskId = input.plan.tasks[1].taskId;
	store.updateTaskStatus(runId, taskId, { status: 'completed', targetTreeSha: candidateTree });
	store.updateTaskStatus(runId, nextTaskId, { status: 'in_progress', parentTreeSha: candidateTree });
	const predecessor = qualifyFixturePredecessor({ runtime: briefRuntime, active, plan: input.plan, parentTreeSha, candidateTree, outOfScope });
	const briefInput = { taskId: nextTaskId, candidateTree };
	const nextBrief = buildPinnedTaskBrief(briefRuntime, active, briefInput);
	const packet = JSON.parse(nextBrief.content);
	assert.deepEqual(packet.specification.acceptanceCriteria, [input.draft.acceptanceCriteria[0]]);
	assert.deepEqual(packet.obligations.map(({ obligationId, caseId, testCases }) => ({ obligationId, caseId, testCases })), [
		{ obligationId: 'visible', caseId: 'AC-01.1', testCases: [{ file: 'src/a.spec.mjs', caseKey: 'visible' }] },
	]);
	assert.deepEqual(packet.checks, [{ checkId: 'unit', maxOutputBytes: 512 }]);
	assert.deepEqual(packet.files.find(file => file.path === 'src/a.spec.mjs'), { path: 'src/a.spec.mjs', state: 'absent' });
	assert.equal(packet.files.find(file => file.path === candidatePath).byteLength, Buffer.byteLength('export const reviewFixture = 1;\n'));
	assert.equal(packet.standingRules.completion, COMPLETION_SENTENCE);
	assert.equal(nextBrief.digest, sha256(nextBrief.content));
	const revision = { treeSha: candidateTree, sequence: 0 };
	const callTool = createRegisteredCandidateToolPort(briefRuntime, active, nextTaskId, () => revision);
	const testPath = 'src/a.spec.mjs';
	const action = { method: 'propose_edit', expectedRevision: revision, path: testPath,
		expectedBlob: null, content: 'export const evidence = true;\n' };
	const { proposed } = callTool(action);
	const stagedBrief = buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, candidateTree: proposed.treeSha });
	assert.equal(Buffer.byteLength(action.content), JSON.parse(stagedBrief.content).files.find(file => file.path === testPath).byteLength);
	assert.equal(fs.existsSync(path.join(input.rootDir, testPath)), false);
	let observations = 0;
	const revoked = createRegisteredCandidateToolPort(briefRuntime, active, nextTaskId, () =>
		++observations === 1 ? revision : proposed);
	assert.throws(() => revoked(action), error => error.metadata?.reason === 'STALE_CANDIDATE_REVISION');
	fs.writeFileSync(path.join(input.rootDir, candidatePath), 'uncommitted snapshot should not appear');
	assert.deepEqual(buildPinnedTaskBrief(briefRuntime, active, briefInput), nextBrief);
	assert.throws(() => buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, contextPaths: ['src/undeclared.ts'] }), deny);
	assert.throws(() => buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, contextPaths: null }), deny);
	assert.throws(() => buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, candidateTree: outOfScope }));
	assert.throws(() => buildPinnedTaskBrief({ ...briefRuntime, gitCli: () => { throw new Error('Git unavailable'); } }, active, briefInput),
		{ code: 'POLICY_VIOLATION' });
	const sourceWithExactBytes = 'export const text = "e\u0301";\r\n';
	fs.writeFileSync(path.join(input.rootDir, 'src/a.ts'), sourceWithExactBytes);
	git(['-c', 'core.autocrlf=false', 'add', '--', 'src/a.ts']);
	const exact = buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, candidateTree: git(['write-tree']) });
	assert.equal(exact.content.normalize('NFC'), exact.content);
	assert.equal(JSON.parse(exact.content).files.find(file => file.path === 'src/a.ts').byteLength, Buffer.byteLength(sourceWithExactBytes));
	git(['read-tree', candidateTree]);
	fs.writeFileSync(path.join(input.rootDir, 'src/a.ts'), `// Authorization: Bearer ${'a'.repeat(24)}\n`);
	git(['add', '--', 'src/a.ts']);
	assert.throws(() => buildPinnedTaskBrief(briefRuntime, active, { ...briefInput, candidateTree: git(['write-tree']) }), { code: 'INVALID_CONTRACT' });
	git(['read-tree', candidateTree]);

	await predecessor.verifyAssessmentFence(raw, admission, nextBrief);
	verifyCandidatePublication({ runtime: briefRuntime, reopened, active, taskId: nextTaskId, candidateTree, action, git, predecessor });
	const generating = stage(active, 'SNAPSHOT_GENERATION', 'RECONCILIATION_COMPLETED', { activeGeneration: 1 });
	const materialized = store.saveGeneration({ schemaVersion: '1.0.0', runId, generation: 1,
		baseCommitSha: input.approval.baseCommitSha, targetTreeSha: candidateTree, scopeFingerprints: {},
		taskOwnedPaths: input.plan.tasks[0].authoredPaths,
		materializedAt: instant.toISOString() });
	const reviewing = stage(generating, 'REVIEWING_GENERATION', 'GENERATION_MATERIALIZED', { targetTreeSha: materialized.targetTreeSha });
	assert.equal(authorizeRegisteredApiOperation(reopened, staged.request, instant), false);
	const review = baseRequest({ runId, operationId: `${runId}:reviewer:g1`, profile: reviewerProfile,
		attribution: { taskId: sha256(runId).slice(0, 24), nodeId: 'execute_reviewer', roleId: 'reviewer', generation: 1,
			nodeAttempt: 1, phase: 'review' } });
	await assert.rejects(executeOperation(review, dispatch), denial);
	assert.throws(() => preparePinnedReviewerApi(store, reviewing, { ...review, attribution: raw.attribution }, instant), deny);
	const requests = [];
	const engineGovernor = new RepositoryModelGovernor({ executeOptions: dispatch, execute: (request, opts) => {
		requests.push(request);
		return executeOperation(request, opts);
	} });
	const runtime = new SdlcWorkflowRuntime({
		rootDir: input.rootDir, runtimeStore: reopened, now: () => instant, governor: engineGovernor,
		frozenRouteWorkspace: { governor }, registry: new RoleRegistry({ rootDir: input.rootDir }),
		artifactStore: new ArtifactStore({ runtimeStore: reopened, artifactsDir: fixture.artifactsDir }),
	});
	const realGit = runtime.gitCli;
	runtime.gitCli = () => { throw new Error('Git object unavailable'); };
	await assert.rejects(createExecuteReviewerNode(runtime)({ snapshot: reviewing }), /Could not load the immutable pinned review diff/);
	runtime.gitCli = realGit;
	store.saveGeneration({ ...materialized, taskOwnedPaths: ['src/a.ts'] });
	await assert.rejects(createExecuteReviewerNode(runtime)({ snapshot: reviewing }), /outside its approved ownership/);
	store.saveGeneration(materialized);
	assert.equal(reviewer.callCount, 0);
	const realTransition = runtime.transition.bind(runtime);
	const lost = new Error('review outcome transition lost');
	runtime.transition = (_snapshot, transition) => {
		assert.equal(transition.eventType, 'REVIEW_EVALUATED', JSON.stringify(transition.updates.lastError));
		throw lost;
	};
	await assert.rejects(createExecuteReviewerNode(runtime)({ snapshot: reviewing }), lost);
	assert.equal(reviewer.callCount, 1);
	assert.match(requests[0].prompt, /\+export const reviewFixture = 1;/);
	assert.equal(requests[0].implementationBindingRef, undefined);
	assert.equal(requests[0].routingConstraints.exactRouteId, undefined);
	assert.equal(reopened.getModelOperation(review.operationId).routeId, reviewerRoute);
	runtime.transition = realTransition;
	const result = await createExecuteReviewerNode(runtime)({ snapshot: reviewing });
	assert.equal(result.snapshot.state, 'VERIFYING_PREFLIGHT');
	assert.equal(reviewer.callCount, 1);
	assert.equal(api.callCount, 1);
}
