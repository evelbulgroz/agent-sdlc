import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createPilotPnpmPackageRunner } from '../../workflow/pilot-pnpm-package.ts';

const pnpmRoot = process.env.AGENT_SDLC_FIXTURE_PNPM_9_ROOT;
const settings = { skip: !pnpmRoot && 'requires pinned pnpm 9 and Bubblewrap', timeout: 240_000 };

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
	const passed = await runner.run(workspace, pin, signal);
	assert.equal(passed.exitCode, 0, passed.output);
	assert.equal(passed.report, '{"success":true}');
	write('fail-posttest', '');
	const failed = await runner.run(workspace, pin, signal);
	assert.notEqual(failed.exitCode, 0, failed.output);
	assert.equal(failed.report, '');
});
