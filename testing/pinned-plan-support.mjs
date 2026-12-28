import fs from 'node:fs';
import path from 'node:path';
import { implementationRouteFixture, makeTempDir, writeGoalFile, writeSyntheticHostProfile } from './shell-driver-support.ts';

export const MAIN = 'tools/agent-sdlc/cli/cli.mjs';
export const SPEC = 'tools/agent-sdlc/cli/cli.spec.mjs';
export const OTHER = 'tools/agent-sdlc/cli/other.mjs';
export const PACKAGE_JSON = 'tools/agent-sdlc/package.json';

export function pinnedTask(overrides = {}) {
	const authoredPaths = overrides.authoredPaths ?? [MAIN, SPEC];
	return {
		taskId: 'slice-task', sliceId: 'behavior', targetPackage: 'tools', dependsOn: [],
		authoredPaths, pathPrefixes: authoredPaths, deliveryLayers: ['tooling'],
		generatedOutputs: [], dependencyMutations: [], generatorCommand: null,
		verificationCommand: ['pnpm', 'run', 'test:unit'],
		shadowPaths: { unhappy: 'Invalid input', timeout: 'Deadline', empty: 'Empty input', boundary: 'Scope escape' },
		implementation: { schemaVersion: '1.0.0', checkIds: ['unit'], edits: authoredPaths.map(file => ({ path: file, mode: 'create-text' })) },
		...overrides,
	};
}

export function pinnedManifest(tasks = [pinnedTask()], overrides = {}) {
	return {
		schemaVersion: '2.0.0',
		slices: [{ sliceId: 'behavior', kind: 'vertical', goal: 'Ship the slice', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
		tasks,
		...overrides,
	};
}

/** Temp host root with the approved route configured, a complete goal file, and a plan writer. */
export function pinnedRoot(t, { configured = true, owningContext } = {}) {
	const rootDir = makeTempDir('pinned-plan');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const route = implementationRouteFixture();
	writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', workspace: { repositoryScopes: ['tools'] },
		...(configured ? { implementationRoutes: { schemaVersion: '1.0.0', routes: [route] } } : {}),
	});
	const goalFile = writeGoalFile(rootDir, owningContext === undefined ? {} : { owningContext });
	fs.writeFileSync(goalFile, fs.readFileSync(goalFile, 'utf8')
		.replace(`- ${MAIN}`, [MAIN, SPEC, OTHER, PACKAGE_JSON].map(file => `- ${file}`).join('\n')));
	const planFile = path.join(rootDir, 'plan.json');
	const writePlan = manifest => fs.writeFileSync(planFile, JSON.stringify(manifest));
	return { rootDir, route, goalFile, planFile, writePlan };
}
