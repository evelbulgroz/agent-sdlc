import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { completeSpecJson, throwingGovernor } from '../../testing/cli-test-support.ts';
import { buildPilotBaseBrief } from '../../execution/pilot-base-brief.ts';
import { hashPilotPlanningManifest, validatePilotPlanningManifest } from '../../policy/pilot-planning-manifest.ts';
import { createDefaultAuthorizationEnvelope } from '../../policy/authorization.ts';
import { hashTaskPlanProjection } from '../../policy/contracts.ts';
import { sha256 } from '../../policy/contracts/primitives.ts';
import { planTaskDag } from '../../policy/task-planner.ts';
import { approvedInputHash, parseSpecification, parseTaskManifest } from '../../workflow/specification.ts';
import { runCli } from '../cli.ts';
import { loadStartObligations, productObligationsPath, writeProductObligations } from '../product-obligations-file.ts';
import { createExecuteTasksNode } from '../../workflow/nodes/execute-tasks.ts';
import { createExecutePlanCriticNode } from '../../workflow/nodes/planning.ts';
import { createPrepareWorkspaceNode } from '../../workflow/nodes/workspace.ts';
import { pilotPlanningBoundEvent } from '../../workflow/pilot-dispatch-guard.ts';

const base = '1'.repeat(40);
const paths = ['pkg/widget.ts', 'pkg/widget.spec.ts'];
const args = [
	'check-spec', '--pilot-preview', '--pilot-base-commit', base, '--json',
	'--goal-file', 'goal.json', '--task-plan-file', 'tasks.json', '--obligations-file', 'obligations.json',
];

function fixture(t, { twoTasks = false } = {}) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pilot-preview-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const write = (target, value) => fs.writeFileSync(path.join(rootDir, target), JSON.stringify(value));
	fs.mkdirSync(path.join(rootDir, '.agents'));
	fs.mkdirSync(path.join(rootDir, 'pkg'));
	const spec = completeSpecJson({
		owningContext: 'pkg', touchedSurfaces: [...paths],
		acceptanceCriteria: ['AC-01: The month is selected. Given the landing page. Then the month control is selected. Cases: AC-01.1: month is the default.'],
	});
	const tasks = {
		schemaVersion: '1.0.0',
		slices: [{ sliceId: 'behavior', kind: 'vertical', goal: 'Select the month', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
		tasks: [{
			taskId: 'landing-task', sliceId: 'behavior', targetPackage: 'pkg', authoredPaths: paths,
			pathPrefixes: paths, generatedOutputs: [], dependsOn: [], deliveryLayers: ['application'],
			dependencyMutations: [], generatorCommand: null,
			verificationCommand: ['pnpm', '--filter', 'pkg', 'test'],
			shadowPaths: { unhappy: 'invalid range', timeout: 'late result', empty: 'no records', boundary: 'first month' },
		}],
	};
	const obligations = {
		schemaVersion: '1.0.0',
		obligations: [{
			obligationId: 'month-default', criterionId: 'AC-01', caseId: 'AC-01.1', ownerTaskId: 'landing-task',
			layer: 'unit', profileId: 'unit', testFile: paths[1], implementationPaths: [paths[0]], caseKey: 'month-default',
			observableOutcome: 'Month is selected.', setupAction: 'Open the page.', expectedResult: 'Month is the default.',
		}],
	};
	if (twoTasks) {
		const followup = 'pkg/chart.spec.ts';
		spec.touchedSurfaces.push(followup);
		spec.acceptanceCriteria.push('AC-02: The chart is visible. Given a selected month. Then the chart is visible. Cases: AC-02.1: the chart appears.');
		tasks.slices.push({ ...tasks.slices[0], sliceId: 'chart', acceptanceCriteria: ['AC-02'], dependsOn: ['behavior'] });
		tasks.tasks.push({
			...tasks.tasks[0], taskId: 'chart-task', sliceId: 'chart',
			authoredPaths: [paths[0], followup], pathPrefixes: [paths[0], followup], dependsOn: ['landing-task'],
		});
		tasks.tasks.reverse();
		obligations.obligations.push({
			...obligations.obligations[0], obligationId: 'chart-visible', criterionId: 'AC-02', caseId: 'AC-02.1',
			ownerTaskId: 'chart-task', testFile: followup, caseKey: 'chart-visible',
		});
	}
	write('goal.json', spec);
	write('tasks.json', tasks);
	write('obligations.json', obligations);
	write('pkg/package.json', { name: 'pkg', scripts: { test: 'node --test' } });
	write('.agents/sdlc-host.json', {
		schemaVersion: '1.7.0', profileId: 'demo', repositoryId: 'demo', adapter: 'default',
		workspace: { singlePackages: ['pkg'], allowedPathRoots: ['pkg'] },
		productEvidence: { packageRoot: 'pkg', commands: { unit: {
			argv: [process.execPath, '--test', '{reportPath}'], cwd: 'pkg', layer: 'unit',
			pins: [{ file: 'package.json' }],
		} } },
	});
	const run = (argv = args, { head = base, dirty = '', unavailable = false } = {}) => runCli(argv, {
		rootDir, governor: throwingGovernor(),
		gitCli(executable, command) {
			assert.equal(executable, 'git');
			assert.equal(command[0], '--no-optional-locks');
			if (unavailable) throw new Error('Git unavailable');
			if (command.includes('--show-prefix')) return '';
			if (command.includes('HEAD^{commit}')) return head;
			assert.equal(command[1], 'status');
			return dirty;
		},
	});
	return { rootDir, run, write, spec, tasks, obligations };
}

test('preview binds the checkpoint plan and brief independently of run identity and does not create a run', async (t) => {
	const { rootDir, run, spec, tasks } = fixture(t);
	const before = fs.readdirSync(rootDir);
	const outcome = await run();
	assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.result));
	const preview = outcome.result.pilotPreview;
	assert.deepEqual((await run()).result.pilotPreview, preview);
	assert.deepEqual(fs.readdirSync(rootDir), before);
	const manifest = validatePilotPlanningManifest(preview.manifest);
	assert.deepEqual(manifest.authoredPaths, paths);
	assert.equal(manifest.taskId, 'landing-task');
	assert.equal(manifest.baseCommitSha, base);
	assert.equal(preview.planningManifestHash, hashPilotPlanningManifest(manifest));
	const draft = parseSpecification(JSON.stringify(spec));
	const taskManifest = parseTaskManifest(JSON.stringify(tasks));
	assert.equal(manifest.approvedSpecHash, approvedInputHash(draft, manifest.taskManifestHash));
	const admitted = loadStartObligations({ rootDir, draft, taskManifest, obligationsFile: 'obligations.json' });
	const plan = planTaskDag({
		rootDir, draft, taskManifest, now: '2026-12-18T00:00:00Z',
		authorization: { ...manifest, runId: '2026-12-18-real-pilot', qualityPlan: admitted.qualityPlan },
	});
	const brief = buildPilotBaseBrief(draft, plan, sha256(admitted.document));
	assert.equal(brief.taskPlanHash, manifest.expectedTaskPlanHash);
	assert.equal(sha256(brief), manifest.expectedBaseBriefHash);
	assert.equal(brief.evidenceObligations[0].caseId, 'AC-01.1');
	assert.equal(brief.evidenceChecks[0].profileIds[0], 'unit');
	assert.throws(() => validatePilotPlanningManifest({ ...manifest, authoredPaths: ['../escape'] }), /authoredPaths/);
});

test('preview binds dependent tasks in execution order with separate scopes and case evidence', async (t) => {
	const { run, rootDir, spec, tasks } = fixture(t, { twoTasks: true });
	const outcome = await run();
	assert.equal(outcome.exitCode, 0, JSON.stringify(outcome.result));
	const preview = outcome.result.pilotPreview;
	assert.deepEqual((await run()).result.pilotPreview, preview);
	const manifest = validatePilotPlanningManifest(preview.manifest);
	assert.equal(manifest.schemaVersion, '2.0.0');
	assert.deepEqual(manifest.tasks.map(({ taskId, dependsOn, authoredPaths }) => ({ taskId, dependsOn, authoredPaths })), [
		{ taskId: 'landing-task', dependsOn: [], authoredPaths: paths },
		{ taskId: 'chart-task', dependsOn: ['landing-task'], authoredPaths: [paths[0], 'pkg/chart.spec.ts'] },
	]);
	assert.equal(Object.hasOwn(manifest, 'authoredPaths'), false);
	const draft = parseSpecification(JSON.stringify(spec));
	const taskManifest = parseTaskManifest(JSON.stringify(tasks));
	const admitted = loadStartObligations({ rootDir, draft, taskManifest, obligationsFile: 'obligations.json' });
	const plan = planTaskDag({
		rootDir, draft, taskManifest, now: '2026-12-19T00:00:00Z',
		authorization: { ...manifest, runId: '2026-12-19-real-pilot', qualityPlan: admitted.qualityPlan },
	});
	const brief = buildPilotBaseBrief(draft, plan, sha256(admitted.document));
	assert.equal(sha256(brief), manifest.expectedBaseBriefHash);
	assert.deepEqual(brief.tasks.map((task) => task.evidenceObligations.map((obligation) => obligation.caseId)), [
		['AC-01.1'], ['AC-02.1'],
	]);
	assert.throws(() => validatePilotPlanningManifest({ ...manifest, tasks: [] }), /tasks/);
	assert.throws(() => validatePilotPlanningManifest({ ...manifest, tasks: null }), /tasks/);
	assert.throws(() => validatePilotPlanningManifest({ ...manifest, tasks: manifest.tasks.toReversed() }), /dependency/);
	const [first, second] = manifest.tasks;
	assert.throws(() => validatePilotPlanningManifest({ ...manifest, tasks: [first, { ...second, taskId: first.taskId }] }), /duplicate/);
	assert.notEqual(hashPilotPlanningManifest({
		...manifest, tasks: [first, { ...second, authoredPaths: ['pkg/chart.spec.ts'] }],
	}), preview.planningManifestHash);
});

test('preview fails closed on missing inputs, checkout drift and Git failure', async (t) => {
	const { run } = fixture(t);
	for (const [argv, options, message] of [
		[args.filter((value) => value !== '--json'), {}, /requires --json/],
		[args.slice(0, -2), {}, /--obligations-file/],
		[args, { head: '2'.repeat(40) }, /clean repository root/],
		[args, { dirty: '?? pkg/new-file' }, /clean repository root/],
		[args, { unavailable: true }, /Could not verify/],
	]) {
		const outcome = await run(argv, options);
		assert.equal(outcome.exitCode, 64);
		assert.match(outcome.result.error.message, message);
		assert.equal(outcome.result.pilotPreview, undefined);
	}
});

test('preview binds obligations independently of the task manifest and rejects missing case evidence', async (t) => {
	const { run, write, obligations } = fixture(t);
	const first = await run();
	assert.equal(first.exitCode, 0, JSON.stringify(first.result));
	write('obligations.json', { ...obligations, obligations: [
		{ ...obligations.obligations[0], expectedResult: 'The month remains selected.' },
	] });
	const next = await run();
	assert.equal(next.exitCode, 0, JSON.stringify(next.result));
	const before = first.result.pilotPreview.manifest;
	const after = next.result.pilotPreview.manifest;
	assert.equal(after.taskManifestHash, before.taskManifestHash);
	for (const key of ['obligationsHash', 'expectedTaskPlanHash', 'expectedBaseBriefHash']) {
		assert.notEqual(after[key], before[key]);
	}
	write('obligations.json', { ...obligations, obligations: [] });
	const empty = await run();
	assert.equal(empty.exitCode, 64);
	assert.equal(empty.result.pilotPreview, undefined);
});

for (const twoTasks of [false, true]) test(`a pinned ${twoTasks ? 'two-task' : 'one-task'} pilot cannot enter ordinary plan review, worktree setup or implementation`, async (t) => {
	const { rootDir, run, spec, tasks } = fixture(t, { twoTasks });
	const preview = (await run()).result.pilotPreview;
	assert.ok(preview);
	const now = new Date('2026-12-18T00:00:00Z');
	const runId = '2026-12-18-dispatch-pilot';
	const draft = parseSpecification(JSON.stringify(spec));
	const taskManifest = parseTaskManifest(JSON.stringify(tasks));
	const admitted = loadStartObligations({ rootDir, draft, taskManifest, obligationsFile: 'obligations.json' });
	fs.mkdirSync(path.dirname(productObligationsPath(rootDir, runId)), { recursive: true });
	writeProductObligations(rootDir, runId, admitted.document);
	const authorization = createDefaultAuthorizationEnvelope({
		...preview.manifest, rootDir, runId, now, qualityPlan: admitted.qualityPlan,
	});
	const plan = planTaskDag({ rootDir, draft, taskManifest, authorization, now });
	const snapshot = {
		runId, runtimeRevision: 7, approvedSpecHash: authorization.approvedSpecHash,
		taskManifestHash: authorization.taskManifestHash, approvedPlanPolicyHash: authorization.approvedPlanPolicyHash,
		taskPlanHash: hashTaskPlanProjection(plan), taskPlanFrozen: true,
	};
	const bind = (manifest) => pilotPlanningBoundEvent(snapshot, {
		arm: 'codex', scopeId: 'approved-scope', manifest, manifestHash: hashPilotPlanningManifest(manifest),
	});
	let marker = bind(preview.manifest);
	const runtime = {
		rootDir, now: () => now, governor: throwingGovernor(),
		currentOrAlreadyAdvanced: () => null,
		runtimeStore: { listEvents: () => [marker], getTaskPlan: () => plan, getAuthorization: () => authorization },
		artifactStore: { readJson: () => draft },
		gitCli: () => assert.fail('Ordinary pilot dispatch must not touch the checkout'),
	};
	for (const node of [createExecutePlanCriticNode, createPrepareWorkspaceNode, createExecuteTasksNode]) {
		await assert.rejects(node(runtime)({ snapshot }), { code: 'OPERATION_NOT_PERMITTED', message: /Live pilot dispatch is disabled/ });
	}
	const manifest = preview.manifest;
	marker = bind(twoTasks ? {
		...manifest, tasks: [manifest.tasks[0], { ...manifest.tasks[1], authoredPaths: paths }],
	} : { ...manifest, expectedBaseBriefHash: 'f'.repeat(64) });
	await assert.rejects(createExecutePlanCriticNode(runtime)({ snapshot }), {
		code: 'AUTHORIZATION_INVALID', message: /drifted/,
	});
});
