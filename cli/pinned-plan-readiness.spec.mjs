import assert from 'node:assert/strict';
import test from 'node:test';
import { SILENT_STREAMS, throwingGovernor } from '../testing/shell-driver-support.ts';
import {
	MAIN, OTHER, PACKAGE_JSON, SPEC, pinnedManifest, pinnedRoot, pinnedTask,
} from '../testing/pinned-plan-support.mjs';
import { runCli } from './cli.ts';

async function check(env, { route = true, plan = true, routeId = env.route.routeId } = {}) {
	const argv = ['check-spec', '--goal-file', env.goalFile, '--json'];
	if (plan) argv.push('--task-plan-file', env.planFile);
	if (route) argv.push('--implementation-route', routeId);
	return runCli(argv, { rootDir: env.rootDir, streams: SILENT_STREAMS, governor: throwingGovernor() });
}

const codes = outcome => outcome.result.pinnedRoute.findings.map(finding => finding.code);

test('@ac AC-01 @case AC-01.1 a configured route id is reported in pinnedRoute', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest());
	const outcome = await check(env);
	assert.equal(outcome.result.pinnedRoute.routeId, env.route.routeId, outcome.human);
});

test('@ac AC-01 @case AC-01.2 without the flag there is no pinnedRoute key and a defective plan stays ready', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest([
		pinnedTask(),
		pinnedTask({ taskId: 'second-task', dependsOn: ['slice-task'], authoredPaths: [OTHER] }),
	]));
	const outcome = await check(env, { route: false });
	assert.equal('pinnedRoute' in outcome.result, false);
	assert.equal(outcome.result.ready, true, outcome.human);
});

test('@ac AC-01 @case AC-01.3 an unconfigured route id fails as not configured', async t => {
	const env = pinnedRoot(t, { configured: false });
	env.writePlan(pinnedManifest());
	const outcome = await check(env, { routeId: 'approved-route' });
	assert.equal(outcome.result.error.code, 'OPERATION_NOT_PERMITTED');
	assert.equal(outcome.result.error.metadata.reason, 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED');
});

test('@ac AC-01 @case AC-01.4 an incomplete spec still reports pinnedRoute with its findings', async t => {
	const env = pinnedRoot(t, { owningContext: '' });
	const outcome = await check(env, { plan: false });
	assert.equal(outcome.result.ready, false);
	assert.deepEqual(codes(outcome), ['PIN_REQUIRES_APPROVED_MANIFEST']);
});

test('@ac AC-02 @case AC-02.1 a valid single-task 2.0.0 manifest has no findings and is ready', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest());
	const outcome = await check(env);
	assert.deepEqual(outcome.result.pinnedRoute.findings, []);
	assert.equal(outcome.result.ready, true, outcome.human);
});

test('@ac AC-02 @case AC-02.2 no manifest gives PIN_REQUIRES_APPROVED_MANIFEST with a null taskId', async t => {
	const env = pinnedRoot(t);
	const outcome = await check(env, { plan: false });
	assert.deepEqual(outcome.result.pinnedRoute.findings.map(({ code, taskId }) => ({ code, taskId })),
		[{ code: 'PIN_REQUIRES_APPROVED_MANIFEST', taskId: null }]);
	assert.equal(outcome.result.ready, false);
});

test('@ac AC-02 @case AC-02.3 a single-task 1.0.0 manifest gives only PIN_REQUIRES_APPROVED_MANIFEST', async t => {
	const env = pinnedRoot(t);
	const { implementation: _dropped, ...legacy } = pinnedTask();
	env.writePlan(pinnedManifest([legacy], { schemaVersion: '1.0.0' }));
	const outcome = await check(env);
	assert.deepEqual(codes(outcome), ['PIN_REQUIRES_APPROVED_MANIFEST'], outcome.human);
	assert.equal(outcome.result.ready, false);
});

test('@ac AC-02 @case AC-02.4 two dependent tasks in one vertical slice give only PIN_REQUIRES_SINGLE_TASK', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest([
		pinnedTask(),
		pinnedTask({ taskId: 'second-task', dependsOn: ['slice-task'], authoredPaths: [OTHER] }),
	]));
	const outcome = await check(env);
	assert.deepEqual(codes(outcome), ['PIN_REQUIRES_SINGLE_TASK'], outcome.human);
	assert.equal(outcome.result.ready, false);
});

test('@ac AC-02 @case AC-02.5 an enabling task followed by a vertical task gives only PIN_REQUIRES_SINGLE_TASK', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest([
		pinnedTask({ taskId: 'enabling-task', sliceId: 'enabler', authoredPaths: [OTHER] }),
		pinnedTask({ dependsOn: ['enabling-task'] }),
	], {
		slices: [
			{ sliceId: 'enabler', kind: 'enabling', goal: 'Prepare the slice', acceptanceCriteria: [], dependsOn: [] },
			{ sliceId: 'behavior', kind: 'vertical', goal: 'Ship the slice', acceptanceCriteria: ['AC-01'], dependsOn: ['enabler'] },
		],
	}));
	const outcome = await check(env);
	assert.deepEqual(codes(outcome), ['PIN_REQUIRES_SINGLE_TASK'], outcome.human);
	assert.equal(outcome.result.ready, false);
});

async function mutationOutcome(t, overrides) {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest([pinnedTask(overrides)]));
	const plain = await check(env, { route: false });
	assert.equal(plain.result.ready, true, plain.human + JSON.stringify(plain.result.error ?? plain.result.taskReadiness));
	return check(env);
}

function assertMutation(outcome, ...fields) {
	const [finding, ...rest] = outcome.result.pinnedRoute.findings;
	assert.equal(rest.length, 0, outcome.human);
	assert.equal(finding.code, 'UNSUPPORTED_TASK_MUTATION');
	assert.equal(finding.taskId, 'slice-task');
	for (const field of fields) assert.ok(finding.message.includes(field), finding.message);
	assert.equal(outcome.result.ready, false);
}

test('@ac AC-03 @case AC-03.1 generatedOutputs with its generatorCommand are both named', async t => {
	assertMutation(await mutationOutcome(t, {
		generatedOutputs: [PACKAGE_JSON], generatorCommand: ['pnpm', 'run', 'generate'],
	}), 'generatedOutputs', 'generatorCommand');
});

test('@ac AC-03 @case AC-03.2 a generatorCommand with empty generatedOutputs is named', async t => {
	assertMutation(await mutationOutcome(t, { generatorCommand: ['pnpm', 'run', 'generate'] }), 'generatorCommand');
});

test('@ac AC-03 @case AC-03.3 dependencyMutations on an authored package manifest are named', async t => {
	const authoredPaths = [MAIN, SPEC, PACKAGE_JSON];
	assertMutation(await mutationOutcome(t, {
		authoredPaths, pathPrefixes: authoredPaths,
		implementation: { schemaVersion: '1.0.0', checkIds: ['unit'], edits: [
			{ path: MAIN, mode: 'create-text' }, { path: SPEC, mode: 'create-text' }, { path: PACKAGE_JSON, mode: 'replace-text' },
		] },
		dependencyMutations: [{ manifestPath: PACKAGE_JSON, dependencyName: 'left-pad', fromRange: '^1.0.0', toRange: '^1.1.0' }],
	}), 'dependencyMutations');
});

test('@ac AC-03 @case AC-03.4 removedPaths without retirement are named', async t => {
	assertMutation(await mutationOutcome(t, { removedPaths: [OTHER], pathPrefixes: ['tools/agent-sdlc/cli'] }), 'removedPaths');
});

test('@ac AC-03 @case AC-03.5 retirement set to true is named', async t => {
	assertMutation(await mutationOutcome(t, { retirement: true }), 'retirement');
});

test('@ac AC-04 @case AC-04.1 the human text prints each finding code and message', async t => {
	const env = pinnedRoot(t);
	const outcome = await check(env, { plan: false });
	const [finding] = outcome.result.pinnedRoute.findings;
	assert.ok(outcome.human.includes(`${finding.code}: ${finding.message}`), outcome.human);
});

test('@ac AC-04 @case AC-04.2 a result without pinnedRoute prints no pinned text', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest());
	const outcome = await check(env, { route: false });
	assert.equal(outcome.human.includes('pinnedRoute'), false);
	assert.match(outcome.human, /^check-spec: ready=true/);
});
