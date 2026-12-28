import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCli } from './cli.ts';
import { humanResult } from './human-result.ts';
import { exitCodeForResult } from './exit-codes.ts';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { shellStart } from './shell-driver.ts';
import {
	implementationRouteFixture, makeTempDir, writeGoalFile, SILENT_STREAMS, throwingGovernor, spyOnRunCli, writeSyntheticHostProfile,
} from '../testing/shell-driver-support.ts';

test('shell previews a host-opted pin, refuses stale confirmation, and never starts unpinned instead', async t => {
	const rootDir = makeTempDir('implementation-route-preview');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const goalFile = writeGoalFile(rootDir);
	fs.writeFileSync(goalFile, fs.readFileSync(goalFile, 'utf8')
		.replace('- tools/agent-sdlc/cli/cli.mjs', '- tools/agent-sdlc/cli/cli.mjs\n- tools/agent-sdlc/cli/cli.spec.mjs'));
	const route = implementationRouteFixture();
	const configure = routes => writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', workspace: { repositoryScopes: ['tools'] },
		implementationRoutes: { schemaVersion: '1.0.0', routes },
	});
	const seen = [];
	const options = {
		rootDir, streams: SILENT_STREAMS, governor: throwingGovernor(),
		env: { AGENT_SDLC_PREFERRED_ROUTES: 'different-ambient-route', AGENT_SDLC_EXECUTOR: 'minimal' },
		runCliFn: (args, innerOptions) => { seen.push(args); return runCli(args, innerOptions); },
	};
	const argv = ['shell', 'start', '--goal-file', goalFile, '--json'];
	const authoredPaths = ['tools/agent-sdlc/cli/cli.mjs', 'tools/agent-sdlc/cli/cli.spec.mjs'];
	const taskPlanFile = path.join(rootDir, 'pinned-plan.json');
	fs.writeFileSync(taskPlanFile, JSON.stringify({
		schemaVersion: '2.0.0',
		slices: [{ sliceId: 'behavior', kind: 'vertical', goal: 'Ship the slice', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
		tasks: [{
			taskId: 'slice-task', sliceId: 'behavior', targetPackage: 'tools', dependsOn: [],
			authoredPaths, pathPrefixes: authoredPaths, deliveryLayers: ['tooling'],
			generatedOutputs: [], dependencyMutations: [], generatorCommand: null,
			verificationCommand: ['pnpm', 'run', 'test:unit'],
			shadowPaths: { unhappy: 'Invalid input', timeout: 'Deadline', empty: 'Empty input', boundary: 'Scope escape' },
			implementation: { schemaVersion: '1.0.0', checkIds: ['unit'], edits: authoredPaths.map(path => ({ path, mode: 'create-text' })) },
		}],
	}));
	const pinnedArgs = [...argv, '--task-plan-file', taskPlanFile, '--implementation-route', route.routeId, '--executor', 'minimal'];
	const missing = await runCli(pinnedArgs, options);
	assert.equal(missing.result.error.metadata.reason, 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED');
	assert.deepEqual(seen, []);

	configure([route]);
	const unpinned = await runCli(argv, options);
	assert.equal(unpinned.result.ok, true, unpinned.human);
	assert.equal(unpinned.result.continuation.reason, 'BRIEF_CONFIRMATION_REQUIRED');
	assert.equal(unpinned.result.implementationRoute, undefined);
	const brief = await runCli(pinnedArgs, options);
	assert.equal(brief.exitCode, 3, brief.human);
	assert.equal(brief.result.continuation.reason, 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
	assert.deepEqual(brief.result.implementationRoute, {
		routeId: route.routeId, transport: route.transport, profile: route.profile,
		maxCostCeilingMicrousd: 25_000, dataScope: route.dataScope,
	});
	assert.match(brief.human, /approved-route .*Pinned dispatch is not enabled/);
	assert.notEqual(unpinned.result.briefHash, brief.result.briefHash);
	assert.deepEqual(seen.map(args => args[0]), ['check-spec', 'check-spec']);
	const responseFile = path.join(rootDir, 'confirm.json');
	fs.writeFileSync(responseFile, JSON.stringify({ confirm: true, briefHash: brief.result.briefHash }));

	const switched = await runCli([...argv, '--response-file', responseFile], options);
	assert.match(switched.result.error.message, /confirmation is missing or stale/);
	configure([{ ...route, runtimeDigest: 'b'.repeat(64) }]);
	const stale = await runCli([...pinnedArgs, '--response-file', responseFile], options);
	assert.match(stale.result.error.message, /confirmation is missing or stale/);
	assert.ok(seen.every(args => args[0] === 'check-spec'));
	configure([route]);
	const refused = await runCli([...pinnedArgs, '--response-file', responseFile], options);
	assert.equal(refused.result.error.metadata.reason, 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED');
	assert.deepEqual(seen.at(-1), ['start', '--goal-file', goalFile, '--task-plan-file', taskPlanFile, '--executor', 'minimal',
		'--implementation-route', route.routeId, '--json']);
	assert.equal(fs.existsSync(path.join(rootDir, 'tools/.agent-sdlc')), false);
});

test('@ac AC-03: An unready draft does not start a run', async () => {
	const dir = makeTempDir('ac03');
	const goalFile = writeGoalFile(dir, { owningContext: '' });
	const spy = spyOnRunCli();

	const result = await shellStart({
		goalFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spy,
		engineOptions: { governor: throwingGovernor() },
	});

	assert.equal(result.ready, false);
	assert.ok(result.missingFields.includes('owningContext'));
	assert.equal(exitCodeForResult(result), 2);
	const human = humanResult('shell start', result);
	for (const field of result.missingFields) {
		assert.match(human, new RegExp(field));
	}
	assert.deepEqual(spy.calls, ['check-spec']);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('@ac AC-04: A ready draft is briefed, and a confirming response starts the engine once', async (t) => {
	await t.test('@case AC-04.1: no response file does not start a run', async () => {
		const dir = makeTempDir('ac04-1');
		const acceptanceCriteria = [
			'AC-01: An exact spec is approved. Given a complete grammatical draft and operator approval. Then approvedSpecHash equals the draft hash.',
			'AC-02: A second outcome holds. Given a second input. Then a second result follows.',
		];
		const goalFile = writeGoalFile(dir, { acceptanceCriteria });
		const spy = spyOnRunCli();

		const result = await shellStart({
			goalFile,
			rootDir: REPOSITORY_ROOT,
			streams: SILENT_STREAMS,
			runCliFn: spy,
			engineOptions: { governor: throwingGovernor() },
		});

		assert.equal(result.ready, true);
		assert.equal(result.owningContext, 'tools/agent-sdlc');
		assert.equal(result.acceptanceCriteria.length, 2);
		assert.equal(exitCodeForResult(result), 2);
		const human = humanResult('shell start', result);
		for (const criterion of result.acceptanceCriteria) {
			assert.ok(human.includes(criterion));
		}
		assert.ok(human.includes('tools/agent-sdlc'));
		assert.deepEqual(spy.calls, ['check-spec']);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	await t.test('@case AC-04.2: a confirming response file invokes start once', async () => {
		const dir = makeTempDir('ac04-2');
		const goalFile = writeGoalFile(dir);
		const briefSpy = spyOnRunCli();

		const brief = await shellStart({
			goalFile,
			rootDir: REPOSITORY_ROOT,
			streams: SILENT_STREAMS,
			runCliFn: briefSpy,
			engineOptions: { governor: throwingGovernor() },
		});
		assert.equal(brief.continuation.reason, 'BRIEF_CONFIRMATION_REQUIRED');

		const responseFile = path.join(dir, 'confirm.json');
		fs.writeFileSync(responseFile, JSON.stringify({ confirm: true, briefHash: brief.briefHash }));

		let startCallCount = 0;
		async function fakeRunCliFn(args) {
			if (args[0] === 'check-spec') {
				return realCheckSpec(args);
			}
			if (args[0] === 'start') {
				startCallCount += 1;
				return {
					exitCode: 2,
					result: {
						ok: true,
						command: 'start',
						runId: '2026-01-01-fake-run',
						state: 'WAITING_FOR_ANSWERS',
						continuation: { action: 'answer', reason: 'QUESTIONS_PENDING' },
					},
					human: 'start: WAITING_FOR_ANSWERS',
				};
			}
			throw new Error(`unexpected engine command in test stub: ${args[0]}`);
		}
		function realCheckSpec(args) {
			return runCli(args, { rootDir: REPOSITORY_ROOT });
		}

		const started = await shellStart({
			goalFile,
			slug: 'shell-driver-ac04',
			responseFile,
			rootDir: REPOSITORY_ROOT,
			streams: SILENT_STREAMS,
			runCliFn: fakeRunCliFn,
		});

		assert.equal(startCallCount, 1);
		assert.equal(started.runId, '2026-01-01-fake-run');
		assert.equal(started.state, 'WAITING_FOR_ANSWERS');
		assert.equal(started.ok, undefined, 'driver result must not re-wrap the ok/command envelope');
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

test('shell start rejects a goal file whose sibling task manifest was omitted', async () => {
	const dir = makeTempDir('sibling-manifest');
	const goalFile = writeGoalFile(dir);
	const sibling = goalFile.replace(/\.md$/, '.tasks.json');
	fs.writeFileSync(sibling, '{}\n');
	const spy = spyOnRunCli();

	await assert.rejects(
		() =>
			shellStart({
				goalFile,
				rootDir: REPOSITORY_ROOT,
				streams: SILENT_STREAMS,
				runCliFn: spy,
				engineOptions: { governor: throwingGovernor() },
			}),
		(error) => {
			assert.equal(error.code, 'INVALID_INPUT');
			assert.match(error.message, /--task-plan-file/);
			assert.match(error.message, /sibling task manifest exists/);
			assert.ok(error.message.includes(sibling));
			return true;
		},
	);
	assert.deepEqual(spy.calls, []);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start rejects a goal file whose sibling obligations file was omitted', async () => {
	const dir = makeTempDir('sibling-obligations');
	const goalFile = writeGoalFile(dir);
	const sibling = goalFile.replace(/\.md$/, '.obligations.json');
	fs.writeFileSync(sibling, '{}\n');
	const spy = spyOnRunCli();

	await assert.rejects(
		() =>
			shellStart({
				goalFile,
				rootDir: REPOSITORY_ROOT,
				streams: SILENT_STREAMS,
				runCliFn: spy,
				engineOptions: { governor: throwingGovernor() },
			}),
		(error) => {
			assert.equal(error.code, 'INVALID_INPUT');
			assert.match(error.message, /--obligations-file/);
			assert.match(error.message, /sibling obligations file exists/);
			assert.ok(error.message.includes(sibling));
			return true;
		},
	);
	assert.deepEqual(spy.calls, []);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start passes an explicit obligations file through to check-spec', async () => {
	const dir = makeTempDir('sibling-obligations-explicit');
	const goalFile = writeGoalFile(dir);
	const obligationsFile = goalFile.replace(/\.md$/, '.obligations.json');
	fs.writeFileSync(obligationsFile, '{}\n');
	const calls = [];
	async function spy(args) {
		calls.push(args.slice());
		return {
			exitCode: 2,
			result: {
				ok: true,
				command: 'check-spec',
				ready: false,
				completeness: { missingFields: ['owningContext'], ambiguousFields: [] },
			},
			human: 'check-spec',
		};
	}

	const result = await shellStart({
		goalFile,
		obligationsFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spy,
		engineOptions: { governor: throwingGovernor() },
	});

	assert.equal(result.ready, false);
	assert.deepEqual(calls, [['check-spec', '--goal-file', goalFile, '--json', '--obligations-file', obligationsFile]]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start copies occupied obligation cases into the not-ready result', async () => {
	const dir = makeTempDir('occupied-cases');
	const goalFile = writeGoalFile(dir);
	const remedy = 'Case id AC-01.1 already appears 2 times in pkg/a.spec.mjs. Choose a case id that does not appear in that file and keep the existing tests.';
	async function spy() {
		return {
			exitCode: 2,
			result: {
				ok: true,
				command: 'check-spec',
				ready: false,
				completeness: { missingFields: [], ambiguousFields: [] },
				productObligations: {
					occupiedCases: [{ caseId: 'AC-01.1', testFile: 'pkg/a.spec.mjs', count: 2, remedy }],
				},
			},
			human: 'check-spec',
		};
	}
	const result = await shellStart({
		goalFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spy,
		engineOptions: { governor: throwingGovernor() },
	});
	assert.equal(result.ready, false);
	assert.equal(result.continuation.reason, 'SPEC_INCOMPLETE');
	assert.equal(result.productObligations.occupiedCases[0].count, 2);
	assert.match(humanResult('shell start', result), /keep the existing tests/);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start passes an explicit task manifest through to check-spec', async () => {
	const dir = makeTempDir('sibling-explicit');
	const goalFile = writeGoalFile(dir);
	const sibling = goalFile.replace(/\.md$/, '.tasks.json');
	fs.writeFileSync(sibling, '{}\n');
	const calls = [];
	async function spy(args) {
		calls.push(args.slice());
		return {
			exitCode: 2,
			result: {
				ok: true,
				command: 'check-spec',
				ready: false,
				completeness: { missingFields: ['owningContext'], ambiguousFields: [] },
			},
			human: 'check-spec',
		};
	}

	const result = await shellStart({
		goalFile,
		taskPlanFile: sibling,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spy,
		engineOptions: { governor: throwingGovernor() },
	});

	assert.equal(result.ready, false);
	assert.deepEqual(calls, [['check-spec', '--goal-file', goalFile, '--json', '--task-plan-file', sibling]]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start ignores a tasks file that is not the .md sibling', async () => {
	const dir = makeTempDir('sibling-non-md');
	const goalFile = path.join(dir, 'goal.txt');
	fs.writeFileSync(goalFile, fs.readFileSync(writeGoalFile(dir), 'utf8'));
	fs.writeFileSync(path.join(dir, 'goal.tasks.json'), '{}\n');
	const spy = spyOnRunCli();

	const result = await shellStart({
		goalFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spy,
		engineOptions: { governor: throwingGovernor() },
	});

	assert.equal(result.ready, true);
	assert.deepEqual(spy.calls, ['check-spec']);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start --executor minimal places the flag on the inner start argv', async () => {
	const dir = makeTempDir('executor-forward');
	const goalFile = writeGoalFile(dir);
	const brief = await shellStart({
		goalFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spyOnRunCli(),
		engineOptions: { governor: throwingGovernor() },
	});
	const responseFile = path.join(dir, 'confirm.json');
	fs.writeFileSync(responseFile, JSON.stringify({ confirm: true, briefHash: brief.briefHash }));
	const seen = [];
	async function fakeRunCliFn(args) {
		if (args[0] === 'check-spec') return runCli(args, { rootDir: REPOSITORY_ROOT });
		seen.push(args.slice());
		return {
			exitCode: 2,
			result: {
				ok: true,
				command: 'start',
				runId: '2026-01-01-executor',
				state: 'WAITING_FOR_ANSWERS',
				continuation: { action: 'answer', reason: 'QUESTIONS_PENDING' },
			},
			human: 'start',
		};
	}
	await shellStart({
		goalFile,
		responseFile,
		executor: 'minimal',
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: fakeRunCliFn,
	});
	assert.equal(seen.length, 1);
	const executorFlag = seen[0].indexOf('--executor');
	assert.ok(executorFlag > 0);
	assert.equal(seen[0][executorFlag + 1], 'minimal');
	assert.equal(seen[0].includes('AGENT_SDLC_EXECUTOR'), false);
	fs.rmSync(dir, { recursive: true, force: true });
});

test('shell start --skip-canary places the flag on the inner start argv', async () => {
	const dir = makeTempDir('skip-canary-forward');
	const goalFile = writeGoalFile(dir);
	const brief = await shellStart({
		goalFile,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: spyOnRunCli(),
		engineOptions: { governor: throwingGovernor() },
	});
	const responseFile = path.join(dir, 'confirm.json');
	fs.writeFileSync(responseFile, JSON.stringify({ confirm: true, briefHash: brief.briefHash }));
	const seen = [];
	async function fakeRunCliFn(args) {
		if (args[0] === 'check-spec') return runCli(args, { rootDir: REPOSITORY_ROOT });
		seen.push(args.slice());
		return {
			exitCode: 2,
			result: {
				ok: true,
				command: 'start',
				runId: '2026-01-01-skip-canary',
				state: 'WAITING_FOR_ANSWERS',
				continuation: { action: 'answer', reason: 'QUESTIONS_PENDING' },
			},
			human: 'start',
		};
	}
	await shellStart({
		goalFile,
		responseFile,
		skipCanary: true,
		rootDir: REPOSITORY_ROOT,
		streams: SILENT_STREAMS,
		runCliFn: fakeRunCliFn,
	});
	assert.equal(seen.length, 1);
	assert.ok(seen[0].includes('--skip-canary'));
	fs.rmSync(dir, { recursive: true, force: true });
});
