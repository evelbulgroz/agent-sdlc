import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { FakeModelGovernor } from '../testing/fake-model-governor.ts';
import { SILENT_STREAMS } from '../testing/shell-driver-support.ts';
import { OTHER, pinnedManifest, pinnedRoot, pinnedTask } from '../testing/pinned-plan-support.mjs';
import { runCli } from './cli.ts';

function trusted(t) {
	const env = pinnedRoot(t);
	const governor = new FakeModelGovernor();
	const seen = [];
	const options = {
		rootDir: env.rootDir, streams: SILENT_STREAMS, governor,
		frozenRouteWorkspace: { governor: {
			assessImplementationRoute: () => assert.fail('a refused plan must not assess a route'),
			registerImplementationRun: () => assert.fail('a refused plan must not register a route'),
		} },
		gitCli: () => `${'a'.repeat(40)}\n`,
		runCliFn: (args, innerOptions) => { seen.push(args); return runCli(args, { ...innerOptions, streams: SILENT_STREAMS }); },
	};
	const argv = ['shell', 'start', '--goal-file', env.goalFile, '--task-plan-file', env.planFile,
		'--implementation-route', env.route.routeId, '--json'];
	return { ...env, governor, seen, options, argv, start: args => runCli(args ?? argv, options) };
}

const twoTasks = () => pinnedManifest([
	pinnedTask(),
	pinnedTask({ taskId: 'second-task', dependsOn: ['slice-task'], authoredPaths: [OTHER] }),
]);

test('@ac AC-02 @case AC-02.1 a two-task 2.0.0 plan whose only former defect was task count returns its brief', async t => {
	const env = trusted(t);
	env.writePlan(twoTasks());
	const outcome = await env.start();
	assert.equal(outcome.result.ready, true, outcome.human);
	assert.equal(outcome.result.continuation.reason, 'BRIEF_CONFIRMATION_REQUIRED');
	assert.equal('pinnedRoute' in outcome.result, false);
});

test('@ac AC-05 @case AC-05.2 the accepted brief creates no run directory and makes no governor call', async t => {
	const env = trusted(t);
	env.writePlan(twoTasks());
	await env.start();
	assert.equal(env.governor.calls.length, 0);
	assert.deepEqual(env.seen.map(args => args[0]), ['check-spec']);
	assert.equal(fs.existsSync(path.join(env.rootDir, 'tools/.agent-sdlc')), false);
});

test('@ac AC-05 @case AC-05.3 a missing manifest is refused the same way in the stock preview', async t => {
	const env = trusted(t);
	const { frozenRouteWorkspace: _stock, ...stock } = env.options;
	const argv = env.argv.filter((_arg, index) => index !== 4 && index !== 5);
	const outcome = await runCli(argv, stock);
	assert.deepEqual(outcome.result.pinnedRoute.findings.map(finding => finding.code), ['PIN_REQUIRES_APPROVED_MANIFEST'], outcome.human);
	assert.equal(outcome.result.continuation.reason, 'PINNED_PLAN_INELIGIBLE');
});

test('@ac AC-05 @case AC-05.4 a valid single-task 2.0.0 plan still returns its brief', async t => {
	const env = trusted(t);
	env.writePlan(pinnedManifest());
	const outcome = await env.start();
	assert.equal(outcome.result.ready, true, outcome.human);
	assert.equal(outcome.result.continuation.reason, 'BRIEF_CONFIRMATION_REQUIRED');
	assert.equal('pinnedRoute' in outcome.result, false);
});

test('@ac AC-05 @case AC-05.5 shell start without the route sends no route flag to check-spec', async t => {
	const env = trusted(t);
	env.writePlan(pinnedManifest());
	const argv = ['shell', 'start', '--goal-file', env.goalFile, '--task-plan-file', env.planFile, '--json'];
	await env.start(argv);
	assert.equal(env.seen[0][0], 'check-spec');
	assert.equal(env.seen[0].includes('--implementation-route'), false);
});

test('@ac AC-06 @case AC-06.1 the human text names the stop reason and each finding', async t => {
	const env = trusted(t);
	env.writePlan(pinnedManifest([pinnedTask({ generatedOutputs: [OTHER], generatorCommand: ['pnpm', 'run', 'generate'] })]));
	const outcome = await env.start();
	assert.match(outcome.human, /PINNED_PLAN_INELIGIBLE/);
	assert.ok(outcome.result.pinnedRoute.findings.length > 0);
	for (const finding of outcome.result.pinnedRoute.findings) {
		assert.ok(outcome.human.includes(`${finding.code}: ${finding.message}`), outcome.human);
	}
});

test('@ac AC-06 @case AC-06.2 a refusal without pinnedRoute prints the same text as before', async t => {
	const env = pinnedRoot(t, { owningContext: '' });
	const outcome = await runCli(['shell', 'start', '--goal-file', env.goalFile, '--json'],
		{ rootDir: env.rootDir, streams: SILENT_STREAMS, governor: new FakeModelGovernor() });
	assert.match(outcome.human, /^shell start: not ready, missing=\[/);
	assert.equal(outcome.human.includes('pinnedRoute'), false);
});
