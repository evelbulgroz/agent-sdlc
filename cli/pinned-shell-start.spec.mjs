import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveRunPaths } from '../persistence/run-paths.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { completeSpecJson } from '../testing/cli-test-support.ts';
import { FakeModelGovernor } from '../testing/fake-model-governor.ts';
import { implementationRouteFixture, makeTempDir, SILENT_STREAMS, writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { taskManifestHash } from '../workflow/specification.ts';
import { runCli } from './cli.ts';

function setup(t, intercept = (_args, _options) => {}) {
	const rootDir = makeTempDir('confirmed-route');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const route = implementationRouteFixture();
	writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', workspace: { repositoryScopes: ['tools'] },
		implementationRoutes: { schemaVersion: '1.0.0', routes: [route] },
	});
	const authoredPaths = ['tools/agent-sdlc/cli/cli.mjs', 'tools/agent-sdlc/cli/cli.spec.mjs'];
	const goalFile = path.join(rootDir, 'goal.json');
	fs.writeFileSync(goalFile, JSON.stringify(completeSpecJson({ touchedSurfaces: authoredPaths })));
	const taskPlanFile = path.join(rootDir, 'goal.tasks.json');
	const responseFile = path.join(rootDir, 'reply.json');
	const manifest = {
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
	};
	const writeManifest = value => fs.writeFileSync(taskPlanFile, JSON.stringify(value));
	writeManifest(manifest);
	const governor = new FakeModelGovernor();
	const options = {
		rootDir, streams: SILENT_STREAMS, governor,
		frozenRouteWorkspace: { governor: {
			assessImplementationRoute: () => assert.fail('startup must not assess a route before plan freeze'),
			registerImplementationRun: () => assert.fail('startup must not register a route before plan freeze'),
		} },
		gitCli: (_cmd, args) => {
			assert.deepEqual(args, ['rev-parse', 'HEAD']);
			return `${'a'.repeat(40)}\n`;
		},
		runCliFn: (args, innerOptions) => {
			intercept(args, innerOptions);
			return runCli(args, { ...innerOptions, streams: SILENT_STREAMS });
		},
	};
	const startArgs = ['shell', 'start', '--slug', 'confirmed-route', '--goal-file', goalFile, '--task-plan-file',
		taskPlanFile, '--implementation-route', route.routeId];
	const confirm = brief => fs.writeFileSync(responseFile, JSON.stringify({ confirm: true, briefHash: brief.result.briefHash }));
	const start = () => runCli([...startArgs, '--response-file', responseFile], options);
	return { rootDir, route, manifest, writeManifest, governor, options, startArgs, confirm, start, responseFile };
}

test('confirmed pinned shell start binds the manifest and reaches route authorization through a shell reply', async t => {
	const { rootDir, route, manifest, governor, options, startArgs, confirm, start, responseFile } = setup(t);
	const brief = await runCli(startArgs, options);
	assert.equal(brief.result.continuation?.action, 'answer', brief.human);
	confirm(brief);
	const started = await start();
	assert.equal(started.result.state, 'WAITING_FOR_APPROVAL', started.human);
	const { runId, hostInvocation } = started.result;
	const store = new RuntimeStore(resolveRunPaths(runId, rootDir).databasePath);
	try {
		const state = store.getRun(runId);
		assert.ok(state.implementationSelectionHash);
		assert.equal(state.taskManifestHash, taskManifestHash(manifest));
		const events = store.listEvents(runId);
		assert.equal(events[0].payload.implementationSelection.routeId, route.routeId);
		assert.equal(governor.calls.length, 1);
		const [critic] = governor.calls;
		assert.equal(critic.profile, 'critic-review');
		assert.equal(events.find(event => event.payload.source === 'spec-critic' &&
			event.eventType === 'MODEL_OPERATION_REQUESTED')?.payload.operationId, critic.operationId);
	} finally { store.close(); }
	const report = await runCli(['reliability', 'routes', '--run', runId], options);
	assert.deepEqual(report.result.intentToRun?.map(item => item.cohort), [route.routeId], report.human);

	fs.writeFileSync(responseFile, JSON.stringify({ ...hostInvocation.responseDocument, action: 'approve' }));
	const replyArgs = ['shell', 'reply', '--run', runId, '--response-file', responseFile];
	const withoutPort = await runCli(replyArgs, { ...options, frozenRouteWorkspace: undefined });
	assert.equal(withoutPort.result.error?.metadata?.reason, 'IMPLEMENTATION_ROUTE_DISPATCH_DISABLED', withoutPort.human);
	const approved = await runCli(replyArgs, options);
	assert.equal(approved.result.state, 'SPEC_APPROVED', approved.human);
	const authorized = await runCli(['shell', 'watch', '--run', runId], options);
	assert.equal(authorized.result.state, 'WAITING_FOR_AUTHORIZATION', authorized.human);
	assert.equal(authorized.result.continuation.action, 'answer');
	assert.equal(authorized.result.pendingInterrupt.request.implementationRoute.routeId, route.routeId);
});

test('pinned startup never uses a stale manifest or a direct start without confirmation', async t => {
	let replaceFile;
	const fixture = setup(t, args => { if (args[0] === 'start') replaceFile?.(); });
	const { rootDir, manifest, writeManifest, governor, options, startArgs, confirm, start } = fixture;
	const brief = await runCli(startArgs, options);
	confirm(brief);
	const changed = { ...manifest, slices: [{ ...manifest.slices[0], goal: 'A different slice goal' }] };
	writeManifest(changed);
	assert.equal((await start()).result.error?.code, 'INVALID_INPUT');
	writeManifest(manifest);
	replaceFile = () => writeManifest(changed);
	assert.equal((await start()).result.error?.code, 'STALE_RESPONSE');
	const direct = await runCli(['start', ...startArgs.slice(2)], options);
	assert.equal(direct.result.error?.code, 'STALE_RESPONSE', direct.human);
	assert.equal(governor.calls.length, 0);
	assert.equal(fs.existsSync(path.join(rootDir, 'docs/specs/runs')), false);
});
