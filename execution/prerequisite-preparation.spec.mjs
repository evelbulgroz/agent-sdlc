import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeSyntheticHostProfile } from '../testing/cli-test-support.ts';
import { computePreparationPolicyHash, computePreparationSelectionBinding } from '../host/verification-preparation.ts';
import { executePreflightVerifier } from '../review/verifier.ts';
import { isPreparationEvidenceCurrent, prepareForVerification } from './verification-preparation.ts';

const TASKS = [{ taskId: 'task-1', targetPackage: 'packages/app' }];

function fixture(script, fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prerequisite-integration-'));
	let deferredCleanup = false;
	try {
		const write = (file, value) => {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), value);
		};
		write('.gitignore', '.corepack/\npackages/app/dist/\npackages/app/generated/\nignored.txt\ntools/.agent-preflight-last.json\n');
		write('package.json', JSON.stringify({ name: 'fixture-root', packageManager: 'pnpm@9.0.0' }));
		write('packages/app/package.json', JSON.stringify({ name: '@fx/app' }));
		write('.corepack/pnpm/9.0.0/.corepack', JSON.stringify({ locator: { name: 'pnpm', reference: '9.0.0' }, hash: 'sha256.fixture' }));
		write('.corepack/pnpm/9.0.0/bin/pnpm.cjs', script);
		const build = {
			id: 'build', targetPackages: ['packages/app'], packagePath: 'packages/app',
			argv: ['pnpm', '--filter', '@fx/app', 'build'], outputPathPrefixes: ['dist'],
		};
		const prerequisite = {
			id: 'setup', targetPackages: ['packages/app'], packagePath: 'packages/app',
			argv: ['pnpm', '--filter', '@fx/app', 'test'], outputPathPrefixes: ['generated'],
			requiredOutputs: ['generated/config.json'], runtimePaths: [
				'/usr/bin/env', '/usr/bin/node', '/usr/bin/pnpm', '/usr/share/nodejs',
				fs.realpathSync('/usr/bin/env'), '/lib', '/lib64',
			], dependencyPaths: ['.corepack', 'packages/app/dist'], dependsOn: ['build'],
		};
		const config = { builds: [build], prerequisites: [prerequisite] };
		writeSyntheticHostProfile(root, { verificationPreparation: config });
		const git = (args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
		git(['init', '--quiet']);
		git(['add', '-A']);
		git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
		write('ignored.txt', 'before');
		const result = fn({ root, config, write });
		if (result instanceof Promise) {
			deferredCleanup = true;
			return result.finally(() => fs.rmSync(root, { recursive: true, force: true }));
		}
		return result;
	} finally {
		if (!deferredCleanup) fs.rmSync(root, { recursive: true, force: true });
	}
}

function prepare({ root, config, write }, onBuild, recorded = []) {
	return prepareForVerification({
		worktreeDir: root, runId: 'run-1', taskId: 'task-1', scope: 'task-1', planTasks: TASKS,
		authorizedPolicyHash: computePreparationPolicyHash(config),
		frozenSelectionHash: computePreparationSelectionBinding(config, TASKS).digest,
		execCli: (cmd, argv) => {
			assert.deepEqual([cmd, ...argv], ['pnpm', '--filter', '@fx/app', 'build']);
			onBuild();
			write('packages/app/dist/marker', 'built');
			return '';
		},
		recordEvidence: (evidence) => recorded.push(evidence),
	});
}

test('@ac AC-01 @case AC-01.1 builds precede the isolated prerequisite and a single bound success', () => {
	fixture(`
		const fs = require('fs');
		const built = fs.readFileSync('/workspace/packages/app/dist/marker', 'utf8');
		fs.writeFileSync('/workspace/packages/app/generated/config.json', built);
	`, (context) => {
		let builds = 0;
		const recorded = [];
		const result = prepare(context, () => { builds += 1; }, recorded);
		assert.equal(result.ok, true, result.output);
		assert.equal(builds, 1);
		assert.equal(fs.readFileSync(path.join(context.root, 'packages/app/generated/config.json'), 'utf8'), 'built');
		assert.equal(recorded.length, 1);
		assert.deepEqual(recorded[0].steps.map((step) => step.id), ['build', 'setup']);
		assert.equal(recorded[0].status, 'passed');
		assert.equal(isPreparationEvidenceCurrent(result.evidence, result.steps), true);
		context.write('ignored.txt', 'after');
		assert.equal(isPreparationEvidenceCurrent(result.evidence, result.steps), false);
	});
});

test('@ac AC-03 @case AC-03.1 a failed prerequisite records failure without a passing preparation artifact', () => {
	fixture("process.exit(4);", (context) => {
		const recorded = [];
		const result = prepare(context, () => {}, recorded);
		assert.equal(result.ok, false);
		assert.equal(result.reason, 'prerequisite-failed');
		assert.equal(recorded.length, 1);
		assert.equal(recorded[0].status, 'failed');
		assert.equal(recorded[0].failure.stepId, 'setup');
		assert.equal(fs.existsSync(path.join(context.root, 'packages/app/generated/config.json')), false);
	});
});

test('@ac AC-02 @case AC-02.3 policy drift during a build requires reauthorization before setup', () => {
	fixture("throw new Error('must not run');", (context) => {
		assert.throws(() => prepare(context, () => {
			writeSyntheticHostProfile(context.root, { verificationPreparation: {
				...context.config, prerequisites: [{ ...context.config.prerequisites[0], requiredOutputs: ['generated/other'] }],
			} });
		}), (error) => error.code === 'AUTHORIZATION_INVALID');
		assert.equal(fs.existsSync(path.join(context.root, 'packages/app/generated/config.json')), false);
	});
});

test('@ac AC-01 @case AC-01.1 preflight verification starts only after successful isolated preparation', async () => {
	await fixture(`
		const fs = require('fs');
		fs.writeFileSync('/workspace/packages/app/generated/config.json',
			fs.readFileSync('/workspace/packages/app/dist/marker', 'utf8'));
	`, async (context) => {
		const git = (args) => execFileSync('git', args, { cwd: context.root, encoding: 'utf8' }).trim();
		const baseCommitSha = git(['rev-parse', 'HEAD']);
		const targetTreeSha = git(['rev-parse', 'HEAD^{tree}']);
		const calls = [];
		const verifier = await executePreflightVerifier({
			runId: '2026-11-01-prep-final', worktreeDir: context.root, baseCommitSha, targetTreeSha,
			prepare: () => prepare(context, () => { calls.push('build'); }),
			execCli: () => {
				calls.push('verify');
				assert.equal(fs.readFileSync(path.join(context.root, 'packages/app/generated/config.json'), 'utf8'), 'built');
				context.write('tools/.agent-preflight-last.json', JSON.stringify({
					status: 'OK', canonical: true, base: baseCommitSha, gitHeadSha: baseCommitSha,
				}));
				return '';
			},
		});
		assert.equal(verifier.status, 'PASS', JSON.stringify(verifier.failurePacket));
		assert.deepEqual(calls, ['build', 'verify']);
	});
});

test('@ac AC-03 @case AC-03.1 a failed isolated prerequisite prevents preflight verification', async () => {
	await fixture('process.exit(4);', async (context) => {
		const git = (args) => execFileSync('git', args, { cwd: context.root, encoding: 'utf8' }).trim();
		let verifierCalls = 0;
		const verifier = await executePreflightVerifier({
			runId: '2026-11-01-prep-final', worktreeDir: context.root,
			baseCommitSha: git(['rev-parse', 'HEAD']), targetTreeSha: git(['rev-parse', 'HEAD^{tree}']),
			prepare: () => prepare(context, () => {}),
			execCli: () => { verifierCalls += 1; return ''; },
		});
		assert.equal(verifier.status, 'FAIL');
		assert.equal(verifierCalls, 0);
		assert.match(verifier.failurePacket.failedCommand, /verification-preparation:setup:prerequisite-failed/);
	});
});
