import assert from 'node:assert/strict';
import { hashTaskPlanProjection } from '../policy/contracts.ts';
import { taskManifestHash } from '../workflow/specification.ts';
import { H, TIME } from './quality-test-support.ts';
import { prepareNativeBase } from './pinned-preflight-fixture.mjs';
import { taskQualityFixture } from './task-quality-fixture.ts';

export const checkId = 'unit';
export const newPath = 'src/new/value.ts';
export const declaration = edits => ({ schemaVersion: '1.0.0', edits, checkIds: [checkId] });
export const create = path => ({ path, mode: 'create-text' });
export const replace = path => ({ path, mode: 'replace-text' });

export function bindManifest(input) {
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

export function setup(t, configure = () => {}, native = false, prepareBase) {
	const base = native ? rootDir => { prepareNativeBase(rootDir); prepareBase?.(rootDir); } : prepareBase;
	const { rootDir, plan: baseline, auth, store } = taskQualityFixture(t, { prepareBase: base });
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

