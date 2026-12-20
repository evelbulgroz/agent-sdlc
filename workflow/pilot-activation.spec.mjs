import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { sha256 } from '../policy/contracts/primitives.ts';
import {
	hashPilotActivationManifest, pilotActivationRegistration, validatePilotActivationManifest,
} from '../policy/pilot-activation-manifest.ts';
import { buildCriticOperationId, computeScopeDigest } from '../review/critic-review.ts';
import { exerciseLiveTaskPair } from '../testing/qualification/fixtures/pilot-live-task-pair.mjs';
import { preparePilotActivation } from './pilot-activation.ts';
import { assertOrdinaryDispatchPermitted } from './pilot-dispatch-guard.ts';
import { preparePilotTaskLaunchGrant, runApprovedPilotTaskArm } from './pilot-task-launch.ts';
import { runApprovedPilotTaskPair } from './pilot-task-pair.ts';
import { runApprovedQualityCorrection } from './quality-correction-runner.ts';

const hash = (value) => value.repeat(64);
const policyBytes = Buffer.from('{"schemaVersion":"1.0.0"}\r\n');
const path = '.agents/model-usage-policy.json';
const blob = 'b'.repeat(40);
const apiRun = '2026-12-18-pilot-api';
const codexRun = '2026-12-18-pilot-codex';
const now = new Date('2026-12-18T12:00:00Z');
const planning = {
	schemaVersion: '1.0.0', baseCommitSha: 'a'.repeat(40), approvedSpecHash: hash('1'),
	taskManifestHash: hash('2'), obligationsHash: hash('3'), expectedTaskPlanHash: hash('4'),
	expectedBaseBriefHash: hash('5'), taskId: 'page-wire', allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'],
	authoredPaths: ['pkg/feature.ts'], removedPaths: [], generatedOutputs: [],
};
const draft = {
	schemaVersion: '1.0.0', planning, readablePaths: ['pkg/context.ts'],
	policy: { path, baseFileSha256: createHash('sha256').update(policyBytes).digest('hex'), effectivePolicyHash: hash('6') },
	budget: { scopeId: 'offline-activation', deadlineAtMs: now.getTime() + 10_000, ceilingMicrousd: 600_000 },
	api: { runId: apiRun, routeId: 'quality-api', profile: 'implementer', model: 'gpt-fixture', vendor: 'openai' },
	codex: {
		runId: codexRun, routeId: 'codex', profile: 'implementer', model: 'gpt-fixture', vendor: 'openai',
		credentialMode: 'process-api-key', version: '0.178.0', executableSha256: hash('7'), launchConfigHash: hash('8'),
	},
	reviewRoutes: [{ routeId: 'quality-review', phase: 'qa', profile: 'critic-review', model: 'fixture-review', vendor: 'google' }],
};
const fixture = { ...draft, budget: { ...draft.budget, registrationHash: sha256(pilotActivationRegistration(draft)) } };

function gitRead({ mode = '100644', bytes = policyBytes, missing = false } = {}) {
	const commands = [
		[['cat-file', '-t', planning.baseCommitSha], 'commit\n'],
		[['ls-tree', '--full-tree', '-z', planning.baseCommitSha, '--', path], missing ? '' : `${mode} blob ${blob}\t${path}\0`],
		[['cat-file', '-s', blob], `${bytes.length}\n`],
		[['cat-file', 'blob', blob], bytes],
	];
	return (command, args) => {
		assert.equal(command, 'git');
		const [expected, result] = commands.shift();
		assert.deepEqual(args, ['--no-replace-objects', '--literal-pathspecs', ...expected]);
		return result;
	};
}

test('prepares an offline binding only for the approved arm, shared grant and committed policy bytes', () => {
	const manifestHash = hashPilotActivationManifest(fixture);
	const reg = pilotActivationRegistration(validatePilotActivationManifest(fixture));
	assert.deepEqual(reg.members.map(({ runId, phase, mode }) => [runId, phase, mode]), [
		[apiRun, 'implementation', 'api-call'], [codexRun, 'implementation', 'cli-segment'],
		[apiRun, 'qa', 'api-call'], [codexRun, 'qa', 'api-call'],
	]);
	const result = preparePilotActivation({
		input: fixture, approval: { manifestHash, arm: 'codex', runId: codexRun },
		snapshot: { ...planning, runId: codexRun, runtimeRevision: 7 }, rootDir: '/fixture', gitCli: gitRead(), now,
	});
	assert.equal(result.status, 'offline-only');
	assert.equal(result.event.payload.activation.manifestHash, manifestHash);
	assert.equal(result.event.payload.arm, 'codex');
});

test('rejects missing input, scope widening, matching reviewer and a changed budget registration', () => {
	for (const [input, text] of [
		[null, /Invalid pilot activation manifest/],
		[{ ...fixture, readablePaths: [] }, /readablePaths/],
		[{ ...fixture, readablePaths: ['outside.ts'] }, /read scope/],
		[{ ...fixture, readablePaths: ['pkg/.git/config'] }, /readablePaths/],
		[{ ...fixture, codex: { ...fixture.codex, model: 'other-model' } }, /same OpenAI model/],
		[{ ...fixture, reviewRoutes: [{ ...fixture.reviewRoutes[0], vendor: 'openai' }] }, /non-OpenAI/],
		[{ ...fixture, budget: { ...fixture.budget, ceilingMicrousd: 900_000 } }, /registration hash/],
	]) assert.throws(() => validatePilotActivationManifest(input), text);
});

test('rejects approval or deadline drift and does not trust symlink, absent or changed policy blobs', () => {
	const approval = { manifestHash: hashPilotActivationManifest(fixture), arm: 'api', runId: apiRun };
	const params = { input: fixture, approval, snapshot: { ...planning, runId: apiRun, runtimeRevision: 7 }, rootDir: '/fixture', now };
	const noGit = () => assert.fail('unapproved input must not reach Git');
	for (const overrides of [
		{ approval: { ...approval, manifestHash: hash('f') } },
		{ approval: { ...approval, arm: 'codex' } },
		{ now: new Date(fixture.budget.deadlineAtMs) },
	]) assert.throws(() => preparePilotActivation({ ...params, ...overrides, gitCli: noGit }), /approved arm, run, inputs or deadline/);
	for (const mismatch of [{ mode: '120000' }, { missing: true }, { bytes: Buffer.from('{"schemaVersion":"1.0.0"}\n') }]) {
		assert.throws(() => preparePilotActivation({ ...params, gitCli: gitRead(mismatch) }), /approved regular blob/);
	}
});

test('a persisted activation rechecks policy bytes and deadline before reading plan inputs on re-entry', () => {
	const snapshot = { ...planning, runId: apiRun, runtimeRevision: 7 };
	const { event } = preparePilotActivation({
		input: fixture, approval: { manifestHash: hashPilotActivationManifest(fixture), arm: 'api', runId: apiRun },
		snapshot, rootDir: '/fixture', gitCli: gitRead(), now,
	});
	const runtimeStore = { listEvents: () => [event], getAuthorization: () => assert.fail('must deny before authorization') };
	assert.throws(() => assertOrdinaryDispatchPermitted({
		now: () => now, runtimeStore, rootDir: '/fixture', gitCli: gitRead({ missing: true }),
	}, snapshot), /approved regular blob/);
	assert.throws(() => assertOrdinaryDispatchPermitted({
		now: () => new Date(fixture.budget.deadlineAtMs), runtimeStore, rootDir: '/fixture',
		gitCli: () => assert.fail('expired binding must not reach Git'),
	}, snapshot), /deadline has elapsed/);
});

const dependentPlanning = {
	schemaVersion: '2.0.0', baseCommitSha: planning.baseCommitSha, approvedSpecHash: planning.approvedSpecHash,
	taskManifestHash: planning.taskManifestHash, obligationsHash: planning.obligationsHash,
	expectedTaskPlanHash: planning.expectedTaskPlanHash, expectedBaseBriefHash: planning.expectedBaseBriefHash,
	allowedPackages: planning.allowedPackages, allowedPathPrefixes: planning.allowedPathPrefixes,
	tasks: [
		{ taskId: 'legacy-suite', dependsOn: [], authoredPaths: ['pkg/test.ts'], removedPaths: [], generatedOutputs: [] },
		{ taskId: 'page-wire', dependsOn: ['legacy-suite'], authoredPaths: planning.authoredPaths, removedPaths: [], generatedOutputs: [] },
	],
};
const dependentInput = { ...fixture, planning: dependentPlanning, readablePaths: ['pkg/test.ts', 'pkg/feature.ts'] };

function prepareDependent(input, gitCli) {
	return preparePilotActivation({
		input, gitCli, now, rootDir: '/fixture', snapshot: { ...planning, runId: apiRun, runtimeRevision: 7 },
		approval: { manifestHash: hashPilotActivationManifest(input), arm: 'api', runId: apiRun },
	});
}

function gitContext({
	entry = `100644 blob ${blob}\tpkg/feature.ts\0`, content = Buffer.from('abc'), size = `${content.length}`, timeout = false,
} = {}) {
	const readPolicy = gitRead();
	let policyCalls = 4;
	return (command, args, options) => {
		if (policyCalls-- > 0) return readPolicy(command, args);
		assert.equal(command, 'git');
		assert.deepEqual(args.slice(0, 2), ['--no-replace-objects', '--literal-pathspecs']);
		assert.equal(options.timeout, 10_000);
		if (timeout) throw new Error('simulated Git timeout');
		if (args[2] === 'ls-tree') {
			const path = args.at(-1);
			assert.ok(['pkg/feature.ts', 'pkg/test.ts'].includes(path));
			assert.deepEqual(args.slice(2), ['ls-tree', '--full-tree', '-z', planning.baseCommitSha, '--', path]);
			return entry.replace('pkg/feature.ts', path);
		}
		if (args[3] === '-s') return `${size}\n`;
		assert.deepEqual(args.slice(2), ['cat-file', 'blob', blob]);
		return content;
	};
}

test('prepares the same byte inventory for either ordering of approved dependent-task context paths', () => {
	const { baseContext, status } = prepareDependent(dependentInput, gitContext());
	assert.equal(status, 'offline-only');
	const expectedFile = { size: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' };
	assert.deepEqual(baseContext.files, ['pkg/feature.ts', 'pkg/test.ts'].map(path => ({ path, ...expectedFile })));
	assert.equal(baseContext.baseCommitSha, planning.baseCommitSha);
	assert.deepEqual(prepareDependent({ ...dependentInput, readablePaths: ['pkg/feature.ts', 'pkg/test.ts'] }, gitContext())
		.baseContext, baseContext);
	assert.equal(prepareDependent(dependentInput, gitContext({ content: Buffer.alloc(0) })).baseContext.files[0].size, 0);
});

test('rejects dependent-task context that would fail shared-tool scope or cannot be read from approved base bytes', () => {
	assert.throws(() => prepareDependent({ ...dependentInput, readablePaths: ['pkg/test.ts'] }, gitRead()), /shared tool scope/);
	for (const context of [
		{ entry: '' }, { entry: `120000 blob ${blob}\tpkg/feature.ts\0` }, { size: '65537' },
		{ content: Buffer.from([255]) }, { timeout: true },
	]) {
		assert.throws(() => prepareDependent(dependentInput, gitContext(context)), /pkg\/feature.ts.*not an approved UTF-8 file/);
	}
});

function launchFixture() {
	const baseContext = prepareDependent(dependentInput, gitContext()).baseContext;
	const pins = {
		engineCommit: 'c'.repeat(40), governorCommit: 'd'.repeat(40), codexCompanionSha256: hash('e'),
		baseContextHash: baseContext.inventoryHash,
	};
	const input = {
		kind: 'pilot-task-launch', schemaVersion: '1.0.0', activation: dependentInput, pins,
		acceptEstimatedNotHardBillingCap: true,
	};
	const measurement = {
		engineCommit: pins.engineCommit, governorCommit: pins.governorCommit, codexCompanionSha256: pins.codexCompanionSha256,
		effectivePolicyHash: fixture.policy.effectivePolicyHash, codexExecutableSha256: fixture.codex.executableSha256,
		codexLaunchConfigHash: fixture.codex.launchConfigHash,
	};
	const { approvalHash } = preparePilotTaskLaunchGrant(input);
	let calls = 0;
	let read = gitContext();
	const params = {
		input, approvedHash: approvalHash, arm: 'codex',
		snapshot: { ...planning, runId: codexRun, runtimeRevision: 7 }, rootDir: '/fixture', now: () => now,
		gitCli(...args) {
			if (calls++ === 10) read = gitContext();
			return read(...args);
		},
		measure: async () => measurement,
		execute: async () => assert.fail('denied grant reached the launcher'),
	};
	return { input, approvalHash, params, measurement, baseContext };
}

test('hands only the separately approved task grant, budget, arm and base inventory to the trusted launcher', async () => {
	const { params, approvalHash, baseContext } = launchFixture();
	const result = await runApprovedPilotTaskArm({ ...params, async execute(launch) {
		assert.equal(launch.approvalHash, approvalHash);
		assert.equal(launch.arm, 'codex');
		assert.equal(launch.grant.activation.codex.runId, codexRun);
		assert.deepEqual(launch.grant.activation.budget, fixture.budget);
		assert.deepEqual(launch.baseContext, baseContext);
		return 'scripted launch';
	} });
	assert.equal(result, 'scripted launch');
});

test('never measures a missing, differently approved or differently attributed task grant', async () => {
	for (const change of [{ input: null }, { approvedHash: '' }, { arm: 'api' }, {
		input: { ...launchFixture().input, acceptEstimatedNotHardBillingCap: false },
	}]) {
		const { params } = launchFixture();
		await assert.rejects(runApprovedPilotTaskArm({
			...params, measure: () => assert.fail('unapproved grant reached measurement'), ...change,
		}), /task grant|Task launch|Pilot activation/);
	}
});

test('binds ordered per-task Codex estimates into approval and preserves capacity for API and QA', async () => {
	const { input, approvalHash, params } = launchFixture();
	const estimates = input.activation.planning.tasks.map(({ taskId }) => ({ taskId, estimatedMicrousd: 1 }));
	const approved = preparePilotTaskLaunchGrant({ ...input, codexTaskReservations: estimates });
	assert.notEqual(approved.approvalHash, approvalHash);
	assert.deepEqual(approved.grant.codexTaskReservations, estimates);
	for (const codexTaskReservations of [[], estimates.toReversed(), estimates.map(row => ({
		...row, estimatedMicrousd: input.activation.budget.ceilingMicrousd,
	}))]) {
		assert.throws(() => preparePilotTaskLaunchGrant({ ...input, codexTaskReservations }), /Task launch|task reservations/);
	}
	await assert.rejects(runApprovedPilotTaskArm({
		...params, input: { ...input, codexTaskReservations: estimates },
	}), /approved grant digest/);
});

test('refuses launch after measured pin drift, measurement failure or expiry during measurement', async () => {
	for (const [changes, failure] of [
		[({ measurement }) => ({ measure: async () => ({ ...measurement, codexLaunchConfigHash: hash('f') }) }), /pins differ/],
		[() => ({ measure: async () => { throw new Error('simulated measurement timeout'); } }), /measurement timeout/],
		[() => {
			let clocks = 0;
			return { now: () => clocks++ ? new Date(fixture.budget.deadlineAtMs) : now };
		}, /deadline/],
	]) {
		const setup = launchFixture();
		await assert.rejects(runApprovedPilotTaskArm({ ...setup.params, ...changes(setup) }), failure);
	}
});

function pairFixture({ inject = () => {}, verdict = 'PASS', changedCandidate = false, wrongArtifact = false } = {}) {
	const { params } = launchFixture();
	const calls = [];
	const attempts = [];
	const scope = {
		registrationHash: fixture.budget.registrationHash,
		accounting: { heldMicrousd: 0n, reservedMicrousd: 0n }, blockedByOverrun: false, attempts,
	};
	let reads = 0;
	let read = gitContext();
	const snapshots = { codex: params.snapshot, api: { ...params.snapshot, runId: apiRun } };
	function settle(arm, route, phase, operationId) {
		const row = {
			attemptId: operationId, quiescenceHash: hash('9'), usage: { kind: 'complete' },
			request: { runId: fixture[arm].runId, routeId: route.routeId, profile: route.profile, phase, operationId,
				mode: phase === 'implementation' && arm === 'codex' ? 'cli-segment' : 'api-call',
				registrationHash: scope.registrationHash, deadlineAtMs: fixture.budget.deadlineAtMs },
			modelIdentity: { model: route.model, exchangeCount: 1 },
		};
		attempts.push(row);
		inject(row, scope);
		return row;
	}
	let candidate = hash('a');
	return {
		calls, attempts, settle, options: {
			...params, snapshots,
			gitCli(...args) {
				if (reads++ % 10 === 0) read = gitContext();
				return read(...args);
			},
			register(registration, options) {
				assert.deepEqual(options, { requireFresh: true });
				calls.push('claim');
				return sha256(registration);
			},
			inspect(id) { assert.equal(id, fixture.budget.scopeId); return scope; },
			async executeTask({ arm }, task) {
				const name = `${arm}:${task.taskId}`;
				calls.push(name);
				settle(arm, fixture[arm], 'implementation', name);
				return { status: 'completed' };
			},
			measureCandidate: () => candidate,
			async review({ arm }, candidateDigest) {
				const route = fixture.reviewRoutes[0];
				const name = `${arm}:qa`;
				calls.push(name);
				const artifactHash = hash('c');
				const operationId = buildCriticOperationId({
					runId: fixture[arm].runId, phase: 'qa', scopeDigest: computeScopeDigest(artifactHash), generation: 0,
				});
				const row = settle(arm, route, 'qa', operationId);
				if (changedCandidate) candidate = hash('b');
				return { status: verdict, candidateDigest, artifactHash: wrongArtifact ? hash('d') : artifactHash, operationId,
					settlementHash: row.quiescenceHash, vendor: route.vendor, model: route.model };
			},
		},
	};
}

test('claims once and completes the approved tasks and candidate-bound QA in serial arm order', async () => {
	const { options, calls } = pairFixture({ verdict: 'FAIL' });
	const result = await runApprovedPilotTaskPair(options);
	assert.equal(result.status, 'completed');
	assert.equal(result.arms.api.review.status, 'FAIL');
	assert.equal(result.arms.codex.review.status, 'FAIL');
	assert.deepEqual(calls, ['claim', 'api:legacy-suite', 'api:page-wire', 'api:qa',
		'codex:legacy-suite', 'codex:page-wire', 'codex:qa']);
});

test('claims once in Codex-first order and retains evidence on interruption', async () => {
	const { options, calls } = pairFixture();
	const input = { ...options.input, armOrder: ['codex', 'api'] };
	const { approvalHash } = preparePilotTaskLaunchGrant(input);
	await assert.rejects(runApprovedPilotTaskPair({ ...options, input }), /grant digest/);
	assert.deepEqual(calls, []);
	const result = await runApprovedPilotTaskPair({
		...options, input, approvedHash: approvalHash,
		executeTask(launch, task) {
			if (launch.arm === 'api') throw new Error('provider response must not leak into receipt');
			return options.executeTask(launch, task);
		},
	});
	assert.deepEqual(calls, ['claim', 'codex:legacy-suite', 'codex:page-wire', 'codex:qa']);
	assert.equal(result.status, 'blocked');
	assert.equal(result.reason, 'execution-interrupted');
	assert.equal(result.arm, 'api');
	assert.equal(result.arms.codex.review.status, 'PASS');
	assert.deepEqual(result.arms.api.tasks, []);
	assert.doesNotMatch(JSON.stringify(result), /provider response/);
});

test('quality correction rejects an invalid pilot marker before loading its plan', async () => {
	const runtimeStore = { listEvents: () => [{ eventType: 'PILOT_PLANNING_BOUND', payload: null }],
		getTaskPlan: () => assert.fail('must not load a correction plan') };
	await assert.rejects(runApprovedQualityCorrection({ runtime: { runtimeStore }, snapshot: { runId: 'pilot' } }),
		{ code: 'AUTHORIZATION_INVALID' });
});

test('does not claim the pair with missing approval or a mismatched second run', async () => {
	for (const change of [{ approvedHash: undefined }, { snapshots: { api: { runId: apiRun }, codex: { runId: apiRun } } }]) {
		const { options, calls } = pairFixture();
		await assert.rejects(runApprovedPilotTaskPair({ ...options, ...change }), /approved/);
		assert.deepEqual(calls, []);
	}
});

test('stops without starting the other arm on held cost, model drift or a changed QA candidate', async () => {
	for (const [setup, reason, callsBeforeBlock] of [
		[{ inject: (_row, scope) => { scope.accounting.heldMicrousd = 1n; } }, 'implementation-accounting', 2],
		[{ inject: (row) => { row.modelIdentity.model = 'wrong-model'; } }, 'implementation-identity', 2],
		[{ changedCandidate: true }, 'qa-evidence', 4],
		[{ wrongArtifact: true }, 'qa-evidence', 4],
	]) {
		const { options, calls } = pairFixture(setup);
		const result = await runApprovedPilotTaskPair(options);
		assert.equal(result.status, 'blocked');
		assert.equal(result.arm, 'api');
		assert.equal(result.reason, reason);
		assert.equal(calls.length, callsBeforeBlock);
	}
});

test('composes the API executor, scoped bridge and QA with a scripted owner for both arms', async t => {
	const { report, attempts } = await exerciseLiveTaskPair(t, launchFixture(), pairFixture());
	assert.equal(report.status, 'completed', JSON.stringify(report));
	assert.equal(report.arms.api.review.candidateDigest, report.arms.codex.review.candidateDigest);
	assert.equal(attempts.filter(row => row.request.phase === 'qa').length, 2);
});

test('does not send a Codex candidate to QA when the model skipped the fixed check', async t => {
	const { report, attempts } = await exerciseLiveTaskPair(t, launchFixture(), pairFixture(), { omitCheck: true });
	assert.equal(report.arms.codex.terminalTaskFailure, 'legacy-suite');
	assert.equal(attempts.filter(row => row.request.phase === 'qa').length, 1);
});
