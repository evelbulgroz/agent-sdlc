import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveAcceptanceEvidenceCommand } from './task-verification-plan.ts';
import { runCommandTool } from './tool-commands.ts';

test('pnpm forwards the targeted file and JSON reporter before posttest TAP output', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pnpm-evidence-'));
	try {
		const pkgDir = path.join(root, 'pkg');
		fs.mkdirSync(pkgDir);
		fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'pkg'\n");
		fs.writeFileSync(path.join(root, '.npmrc'), 'enable-pre-post-scripts=true\n');
		const pkg = {
			name: '@fixture/evidence',
			version: '1.0.0',
			scripts: {
				test: 'node vitest-fixture.mjs',
				posttest: 'node posttest.mjs',
			},
		};
		fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkg));
		fs.writeFileSync(path.join(pkgDir, 'vitest-fixture.mjs'), `
import path from 'node:path';
import assert from 'node:assert/strict';
assert.deepEqual(process.argv.slice(2), ['src/history.spec.ts', '--reporter=json']);
console.log(JSON.stringify({ testResults: [{
	name: path.resolve('src/history.spec.ts'),
	assertionResults: [{ status: 'passed', title: '@ac AC-20 @case AC-20.1 returns points' }]
}] }));
`);
		fs.writeFileSync(path.join(pkgDir, 'posttest.mjs'), `
console.log('TAP version 13\\n# Subtest: unrelated posttest\\nok 1 - unrelated posttest\\n1..1');
`);
		const task = {
			targetPackage: 'pkg',
			authoredPaths: ['pkg/src/history.spec.ts'],
			verificationCommand: ['pnpm', '--filter', pkg.name, 'run', 'test'],
		};
		const argv = resolveAcceptanceEvidenceCommand(task, pkg);
		const result = runCommandTool(
			{ command: argv[0], args: argv.slice(1) },
			{ worktreeDir: root, allowedPackages: ['pkg'] },
		);
		assert.equal(result.exitCode, 0, result.stderr);
		assert.match(result.stdout, /unrelated posttest/);
		assert.equal(result.testExecutionEvidence.format, 'json');
		assert.deepEqual(result.testExecutionEvidence.passedTests, [{
			file: path.join(pkgDir, 'src/history.spec.ts'),
			title: '@ac AC-20 @case AC-20.1 returns points',
		}]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
