import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PILOT_PACKAGE_MOUNT_AUDIT } from '../../workflow/pilot-package-mount-audit.ts';
import { createPilotPnpmPackageRunner } from '../../workflow/pilot-pnpm-package.ts';

const pnpmRoot = process.env.AGENT_SDLC_FIXTURE_PNPM_9_ROOT;
const settings = { skip: !pnpmRoot && 'requires pinned pnpm 9 and Bubblewrap', timeout: 240_000 };

test('requires distinct writable verifier mounts, a temporary cache and no nested dependency mounts', () => {
	const paths = [
		['/work', 'rw', 'ext4'], ['/evidence', 'rw', 'ext4'], ['/tmp', 'rw', 'tmpfs'],
		['/store', 'ro', 'ext4'], ['/tools/pnpm', 'ro', 'ext4'], ['/tools/bin/node', 'ro', 'ext4'], ['/etc/hosts', 'ro', 'ext4'],
	];
	const audit = entries => spawnSync(process.execPath, ['-e', PILOT_PACKAGE_MOUNT_AUDIT], {
		input: entries.map(([target, mode, type], index) => `${100 + index} 50 0:44 / ${target} ${mode},nosuid - ${type} dev rw`).join('\n'),
		encoding: 'utf8',
	});
	assert.equal(audit(paths).status, 0);
	for (const entries of [[], paths.slice(1), [...paths, paths[0]], [...paths, ['/store/nested', 'rw', 'tmpfs']],
		paths.map(row => row[0] === '/store' ? ['/store', 'rw', 'ext4'] : row),
		paths.map(row => row[0] === '/tmp' ? ['/tmp', 'rw', 'ext4'] : row)]) {
		const result = audit(entries);
		assert.equal(result.status, 1);
		assert.match(result.stderr, /Unverified pilot package mount/);
	}
});

test('fixed pnpm verification isolates env and honors pretest, test reporting and posttest', settings, async t => {
	const root = fs.mkdtempSync('/tmp/sdlc-pnpm-package-test-');
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const store = path.join(root, 'store');
	const workspace = path.join(root, 'work');
	for (const dir of [store, workspace]) fs.mkdirSync(dir);
	fs.mkdirSync(path.join(store, 'v3', 'files'), { recursive: true });
	const write = (file, text) => fs.writeFileSync(path.join(workspace, file), text);
	const manifest = {
		name: '@pilot-fixture/web', packageManager: 'pnpm@9.15.9', version: '1.0.0',
		scripts: { pretest: 'node gate.cjs pre', test: 'node gate.cjs test', posttest: 'node gate.cjs post' },
	};
	write('package.json', JSON.stringify(manifest));
	write('pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters:\n  .: {}\n");
	write('gate.cjs', `
		const fs = require('node:fs');
		const assert = require('node:assert/strict');
		for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'XAI_API_KEY']) assert.equal(process.env[key], undefined);
		const stage = process.argv[2];
		if (stage === 'pre') fs.writeFileSync('.pretest', 'done');
		if (stage === 'test') {
			assert.equal(fs.readFileSync('.pretest', 'utf8'), 'done');
			assert.ok(process.argv.includes('--outputFile.json=/evidence/package.json'));
			fs.writeFileSync('/evidence/package.json', '{"success":true}');
		}
		if (stage === 'post') {
			assert.equal(fs.readFileSync('/evidence/package.json', 'utf8'), '{"success":true}');
			if (fs.existsSync('fail-posttest')) process.exit(7);
		}
	`);
	const options = { node: fs.realpathSync(process.execPath), pnpmRoot, store, packagePath: '.', packageName: manifest.name };
	assert.throws(() => createPilotPnpmPackageRunner({ ...options, packageName: '*' }), /exact workspace package/);
	const runner = createPilotPnpmPackageRunner(options);
	const pin = await runner.measure();
	const signal = new AbortController().signal;
	const different = createPilotPnpmPackageRunner({ ...options, packageName: '@pilot-fixture/other' });
	await assert.rejects(different.run(workspace, pin, signal), /differs from approval/);
	const nestedStore = path.join(workspace, 'nested');
	fs.mkdirSync(path.join(nestedStore, 'v3', 'files'), { recursive: true });
	const overlapping = createPilotPnpmPackageRunner({ ...options, store: nestedStore });
	await assert.rejects(overlapping.run(workspace, await overlapping.measure(), signal), /overlaps a read-only runtime mount/);
	const passed = await runner.run(workspace, pin, signal);
	assert.equal(passed.exitCode, 0, passed.output);
	assert.equal(passed.report, '{"success":true}');
	assert.deepEqual(passed.packageIsolation, { verificationRuntimeHash: pin, profile: 'audited-pnpm-mounts-v1' });
	write('fail-posttest', '');
	const failed = await runner.run(workspace, pin, signal);
	assert.notEqual(failed.exitCode, 0, failed.output);
	assert.equal(failed.report, '');
	assert.equal(failed.packageIsolation, undefined);
});
