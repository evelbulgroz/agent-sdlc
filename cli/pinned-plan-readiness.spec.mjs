import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function cite(env, criteria) {
	const text = fs.readFileSync(env.goalFile, 'utf8').replace(
		/1\. AC-01:.*\n/,
		criteria.map((item, index) => `${index + 1}. ${item}`).join('\n') + '\n',
	);
	fs.writeFileSync(env.goalFile, text);
}

test('@ac AC-01 @case AC-01.2 two vertical slices with one task each have empty findings and are ready', async t => {
	const env = pinnedRoot(t);
	cite(env, [
		'AC-01: An exact spec is approved. Given a complete grammatical draft and operator approval. Then approvedSpecHash equals the draft hash.',
		'AC-02: The second slice ships. Given the first slice. Then the second behavior is present.',
	]);
	fs.writeFileSync(env.goalFile, fs.readFileSync(env.goalFile, 'utf8').replace(
		'- tools/agent-sdlc/package.json\n',
		'- tools/agent-sdlc/package.json\n- tools/agent-sdlc/cli/other.spec.mjs\n',
	));
	env.writePlan(pinnedManifest([
		pinnedTask({ sliceId: 'first', authoredPaths: [MAIN, SPEC] }),
		pinnedTask({ taskId: 'second-task', sliceId: 'second', dependsOn: ['slice-task'], authoredPaths: ['tools/agent-sdlc/cli/other.spec.mjs'] }),
	], {
		slices: [
			{ sliceId: 'first', kind: 'vertical', goal: 'Ship the first slice', acceptanceCriteria: ['AC-01'], dependsOn: [] },
			{ sliceId: 'second', kind: 'vertical', goal: 'Ship the second slice', acceptanceCriteria: ['AC-02'], dependsOn: ['first'] },
		],
	}));
	const outcome = await check(env);
	assert.deepEqual(outcome.result.pinnedRoute.findings, [], outcome.human + JSON.stringify(outcome.result.error ?? {}));
	assert.equal(outcome.result.ready, true, outcome.human);
});

test('@ac AC-01 @case AC-01.3 two dependent tasks in one vertical slice have empty findings and are ready', async t => {
	const env = pinnedRoot(t);
	env.writePlan(pinnedManifest([
		pinnedTask(),
		pinnedTask({ taskId: 'second-task', dependsOn: ['slice-task'], authoredPaths: [OTHER] }),
	]));
	const outcome = await check(env);
	assert.deepEqual(outcome.result.pinnedRoute.findings, [], outcome.human);
	assert.equal(outcome.result.ready, true, outcome.human);
});

test('@ac AC-01 @case AC-01.4 an enabling slice followed by one vertical slice has empty findings and is ready', async t => {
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
	assert.deepEqual(outcome.result.pinnedRoute.findings, [], outcome.human);
	assert.equal(outcome.result.ready, true, outcome.human);
});

test('@ac AC-01 @case AC-01.5 six vertical slices add no count finding and ready matches the unpinned check', async t => {
	const env = pinnedRoot(t);
	const tasks = [];
	const slices = [];
	const criteria = [];
	for (let index = 0; index < 6; index += 1) {
		const sliceId = `slice-${index}`;
		const taskId = `task-${index}`;
		const file = `tools/agent-sdlc/cli/slice-${index}.spec.mjs`;
		tasks.push(pinnedTask({
			taskId, sliceId, authoredPaths: [file],
			dependsOn: index === 0 ? [] : [`task-${index - 1}`],
		}));
		slices.push({
			sliceId, kind: 'vertical', goal: `Ship slice ${index}`, acceptanceCriteria: [`AC-0${index + 1}`],
			dependsOn: index === 0 ? [] : [`slice-${index - 1}`],
		});
		criteria.push(`AC-0${index + 1}: Slice ${index} ships. Given the draft. Then slice ${index} is present.`);
	}
	cite(env, criteria);
	const goal = fs.readFileSync(env.goalFile, 'utf8').replace(
		'- tools/agent-sdlc/cli/cli.mjs\n',
		tasks.map(task => `- ${task.authoredPaths[0]}`).join('\n') + '\n',
	);
	fs.writeFileSync(env.goalFile, goal);
	env.writePlan(pinnedManifest(tasks, { slices }));
	const pinned = await check(env);
	const plain = await check(env, { route: false });
	assert.deepEqual(codes(pinned).filter(code => code.includes('SINGLE') || code.includes('COUNT')), []);
	assert.equal(pinned.result.pinnedRoute.findings.some(finding => /task/.test(finding.message) && /slice/.test(finding.message) && /\b6\b/.test(finding.message)), false);
	assert.equal(pinned.result.ready, plain.result.ready, pinned.human + plain.human);
});

test('@ac AC-01 @case AC-01.6 a missing manifest, a 1.0.0 manifest, and generatedOutputs keep only the remaining codes', async t => {
	const missing = await check(pinnedRoot(t), { plan: false });
	const legacyEnv = pinnedRoot(t);
	const { implementation: _dropped, ...legacy } = pinnedTask();
	legacyEnv.writePlan(pinnedManifest([legacy], { schemaVersion: '1.0.0' }));
	const legacyOutcome = await check(legacyEnv);
	const generated = await mutationOutcome(t, {
		generatedOutputs: [PACKAGE_JSON], generatorCommand: ['pnpm', 'run', 'generate'],
	});
	assert.deepEqual(codes(missing), ['PIN_REQUIRES_APPROVED_MANIFEST']);
	assert.deepEqual(codes(legacyOutcome), ['PIN_REQUIRES_APPROVED_MANIFEST']);
	assert.deepEqual(codes(generated), ['UNSUPPORTED_TASK_MUTATION']);
	for (const outcome of [missing, legacyOutcome, generated]) {
		assert.equal(JSON.stringify(outcome.result.pinnedRoute).includes('PIN_REQUIRES_SINGLE_TASK'), false);
	}
});

test('@ac AC-01 @case AC-01.7 the CLI note names the remaining codes and the segment limit', () => {
	const readme = fs.readFileSync(new URL('./README.md', import.meta.url));
	const text = readme.toString('utf8');
	assert.ok(text.includes('PIN_REQUIRES_APPROVED_MANIFEST'));
	assert.ok(text.includes('UNSUPPORTED_TASK_MUTATION'));
	assert.equal(text.includes('PIN_REQUIRES_SINGLE_TASK'), false);
	assert.match(text, /PLAN_EXCEEDS_SEGMENT_LIMIT/);
	assert.match(text, /shell start/);
	assert.match(text, /runMaxSegments/);
	assert.ok(readme.byteLength <= 20480, String(readme.byteLength));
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
