import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeSyntheticHostProfile } from '../testing/cli-test-support.ts';
import { loadHostProfile } from './host-profile.ts';
import { VerificationPreparationSchema } from './verification-preparation-schema.ts';
import { computePreparationPolicyHash, selectPreparationPlan } from './verification-preparation.ts';

const build = {
	id: 'build', targetPackages: ['packages/app'], packagePath: 'packages/base',
	argv: ['pnpm', '--filter', '@fx/base', 'build'], outputPathPrefixes: ['dist'],
};
const prerequisite = {
	id: 'setup', targetPackages: ['packages/app'], packagePath: 'packages/app',
	argv: ['pnpm', '--filter', '@fx/app', 'test'], outputPathPrefixes: ['generated'],
	requiredOutputs: ['generated/config.json'], runtimePaths: ['/usr/bin', '/usr/lib'],
	dependencyPaths: ['node_modules'], dependsOn: ['build'],
};

test('@ac AC-01 @case AC-01.1 prerequisites select their build dependencies before ordered setup', () => {
	const config = VerificationPreparationSchema.parse({ builds: [build], prerequisites: [prerequisite] });
	const plan = selectPreparationPlan(config, ['packages/app']);
	assert.deepEqual(plan.steps.map((item) => item.id), ['build']);
	assert.deepEqual(plan.prerequisites.map((item) => item.id), ['setup']);
	assert.match(plan.selectionHash, /^[a-f0-9]{64}$/);
});

test('@ac AC-01 @case AC-01.3 absent and empty prerequisites preserve builds-only hashes and selections', () => {
	const previous = { builds: [build] };
	const empty = { ...previous, prerequisites: [] };
	assert.equal(computePreparationPolicyHash(empty), computePreparationPolicyHash(previous));
	assert.deepEqual(selectPreparationPlan(empty, ['packages/app']), selectPreparationPlan(previous, ['packages/app']));
});

test('@ac AC-02 @case AC-02.3 runtime and dependency closure changes require reauthorization', () => {
	const config = { builds: [build], prerequisites: [prerequisite] };
	const changed = { builds: [build], prerequisites: [{ ...prerequisite, runtimePaths: ['/usr/bin'] }] };
	assert.notEqual(computePreparationPolicyHash(config), computePreparationPolicyHash(changed));
	assert.notEqual(selectPreparationPlan(config, ['packages/app']).selectionHash, selectPreparationPlan(changed, ['packages/app']).selectionHash);
});

test('@ac AC-02 @case AC-02.1 rejects unsafe outputs, closure paths, ids and dependency graphs', () => {
	for (const item of [
		{ ...prerequisite, requiredOutputs: ['outside/config.json'] },
		{ ...prerequisite, runtimePaths: ['/home/operator'] },
		{ ...prerequisite, runtimePaths: ['/workspace'] },
		{ ...prerequisite, dependencyPaths: ['../outside'] },
		{ ...prerequisite, id: 'build' },
		{ ...prerequisite, dependsOn: ['missing'] },
	]) {
		assert.equal(VerificationPreparationSchema.safeParse({ builds: [build], prerequisites: [item] }).success, false);
	}
	assert.equal(VerificationPreparationSchema.safeParse({
		builds: [{ ...build, dependsOn: ['setup'] }], prerequisites: [{ ...prerequisite, dependsOn: [] }],
	}).success, false);
});

test('@ac AC-02 @case AC-02.2 prerequisite-only profiles reject output and dependency symlink escapes', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prerequisite-profile-'));
	const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prerequisite-external-'));
	try {
		fs.mkdirSync(path.join(root, 'packages/app'), { recursive: true });
		const step = { ...prerequisite, dependsOn: [], dependencyPaths: [] };
		writeSyntheticHostProfile(root, { verificationPreparation: { builds: [], prerequisites: [step] } });
		fs.symlinkSync(outside, path.join(root, 'packages/app/generated'));
		assert.throws(() => loadHostProfile(root), /escapes rootDir via symlink/);
		fs.unlinkSync(path.join(root, 'packages/app/generated'));
		fs.symlinkSync(outside, path.join(root, 'node_modules'));
		writeSyntheticHostProfile(root, { verificationPreparation: {
			builds: [], prerequisites: [{ ...step, dependencyPaths: ['node_modules'] }],
		} });
		assert.throws(() => loadHostProfile(root), /escapes rootDir via symlink/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(outside, { recursive: true, force: true });
	}
});
