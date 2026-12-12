import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendPnpmScriptArgs } from './pnpm-script-args.ts';
import { resolveAcceptanceEvidenceCommand, resolveTargetedVerificationCommand } from './task-verification-plan.ts';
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

const NAME = '@fixture/example';
const PAGE = 'src/ui/Page.spec.tsx';
const E2E_PATHS = ['e2e/session-data-sources.spec.ts', 'e2e/session-actions.spec.ts'];

function shapeTask(paths, command) {
	return {
		taskId: 'shape',
		targetPackage: 'frontends/example',
		pathPrefixes: ['frontends/example'],
		authoredPaths: paths.map((file) => `frontends/example/${file}`),
		verificationCommand: command,
	};
}

test('@ac AC-06 @case AC-06.1 Vitest test forwards the file after one separator', () => {
	const command = ['pnpm', '--filter', NAME, 'test'];
	const input = shapeTask([PAGE], command);
	const scripts = { name: NAME, scripts: { test: 'vitest run' } };
	const evidence = ['pnpm', '--filter', NAME, 'test', '--', PAGE, '--reporter=json'];
	assert.deepEqual(resolveAcceptanceEvidenceCommand(input, scripts), evidence);
	assert.deepEqual(resolveTargetedVerificationCommand(input, scripts), evidence.slice(0, -1));
});

test('@ac AC-06 @case AC-06.2 Vitest test:e2e forwards both files with no separator', () => {
	const input = shapeTask(E2E_PATHS, ['pnpm', '--filter', NAME, 'test']);
	const scripts = { name: NAME, scripts: { test: 'vitest run', 'test:e2e': 'vitest run' } };
	const argv = resolveAcceptanceEvidenceCommand(input, scripts);
	assert.deepEqual(argv, [
		'pnpm', '--filter', NAME, 'run', 'test:e2e', ...E2E_PATHS, '--reporter=json',
	]);
	assert.equal(argv.includes('--'), false);
});

test('@ac AC-06 @case AC-06.3 Jest test:e2e ends with one json token', () => {
	const input = shapeTask(E2E_PATHS, ['pnpm', '--filter', NAME, 'test']);
	const scripts = { name: NAME, scripts: { test: 'vitest run', 'test:e2e': 'jest' } };
	const argv = resolveAcceptanceEvidenceCommand(input, scripts);
	assert.deepEqual(argv, ['pnpm', '--filter', NAME, 'run', 'test:e2e', ...E2E_PATHS, '--json']);
	assert.equal(argv.includes('--'), false);
	assert.equal(argv.includes('--reporter=json'), false);
});

test('@ac AC-06 @case AC-06.4 node --test places the separator only on the shorthand form', () => {
	const shorthand = shapeTask([PAGE], ['pnpm', '--filter', NAME, 'test']);
	const targeted = resolveTargetedVerificationCommand(shorthand, { scripts: { test: 'node --test' } });
	assert.deepEqual(targeted, ['pnpm', '--filter', NAME, 'test', '--', PAGE]);
	assert.equal(targeted.includes('--reporter=json'), false);
	const e2e = shapeTask(E2E_PATHS, ['pnpm', '--filter', NAME, 'test']);
	const evidence = resolveAcceptanceEvidenceCommand(e2e, {
		name: NAME, scripts: { test: 'node --test', 'test:e2e': 'node --test' },
	});
	assert.deepEqual(evidence, ['pnpm', '--filter', NAME, 'run', 'test:e2e', ...E2E_PATHS]);
	assert.equal(evidence.includes('--'), false);
	assert.equal(evidence.some((token) => token === '--json' || token === '--reporter=json'), false);
});

test('@ac AC-06 @case AC-06.5 Vitest test:unit appends the reporter with no separator', () => {
	const input = shapeTask([PAGE], ['pnpm', '--filter', NAME, 'test']);
	const scripts = {
		name: NAME,
		scripts: {
			test: 'pnpm run test:unit && pnpm run test:integration',
			'test:unit': 'vitest run',
		},
	};
	const targeted = ['pnpm', '--filter', NAME, 'run', 'test:unit', PAGE];
	assert.deepEqual(resolveTargetedVerificationCommand(input, scripts), targeted);
	const evidence = resolveAcceptanceEvidenceCommand(input, scripts);
	assert.deepEqual(evidence, [...targeted, '--reporter=json']);
	assert.equal(evidence.includes('--'), false);
});

test('@ac AC-06 @case AC-06.6 unchanged commands gain no separator', () => {
	const page = shapeTask([PAGE], ['pnpm', '--filter', NAME, 'test']);
	const compound = { scripts: { test: 'vitest run && node --test scripts/evidence.spec.mjs' } };
	assert.deepEqual(resolveAcceptanceEvidenceCommand(page, compound), ['pnpm', '--filter', NAME, 'test']);
	const registered = ['pnpm', 'run', 'test:unit'];
	assert.deepEqual(resolveAcceptanceEvidenceCommand(page, { scripts: { test: 'vitest run' } }, registered), registered);
	const withPlaceholder = ['pnpm', 'run', 'test:unit', '{reportPath}'];
	assert.deepEqual(resolveAcceptanceEvidenceCommand(page, { scripts: { test: 'vitest run' } }, withPlaceholder), withPlaceholder);
	const exact = shapeTask([PAGE], ['pnpm', 'run', 'test:unit']);
	assert.deepEqual(resolveAcceptanceEvidenceCommand(exact, { scripts: { test: 'vitest run' } }), ['pnpm', 'run', 'test:unit']);
	for (const argv of [registered, withPlaceholder, ['pnpm', 'run', 'test:unit']]) {
		assert.equal(argv.includes('--'), false);
	}
});

test('@ac AC-06 @case AC-06.7 a caller-supplied reporter stays a single trailing token', () => {
	const input = shapeTask([PAGE], ['pnpm', '--filter', NAME, 'test', '--reporter=json']);
	const scripts = { name: NAME, scripts: { test: 'vitest run' } };
	assert.deepEqual(resolveAcceptanceEvidenceCommand(input, scripts), [
		'pnpm', '--filter', NAME, 'test', '--', PAGE, '--reporter=json',
	]);
	const present = ['pnpm', '--filter', NAME, 'run', 'test:e2e', '--', ...E2E_PATHS, '--json'];
	const kept = appendPnpmScriptArgs(present, [], '--json');
	assert.deepEqual(kept, ['pnpm', '--filter', NAME, 'run', 'test:e2e', ...E2E_PATHS, '--json']);
	assert.equal(kept.filter((token) => token === '--json').length, 1);
	assert.equal(kept.includes('--reporter=json'), false);
	assert.equal(kept.includes('--'), false);
});

test('a package filter named run still inserts the shorthand separator', () => {
	const shorthand = appendPnpmScriptArgs(
		['pnpm', '--filter', 'run', 'test'],
		[PAGE],
		'--reporter=json',
	);
	assert.deepEqual(shorthand, ['pnpm', '--filter', 'run', 'test', '--', PAGE, '--reporter=json']);
	assert.equal(shorthand.indexOf('--'), shorthand.indexOf('test') + 1);
	const explicit = appendPnpmScriptArgs(
		['pnpm', '--filter', 'run', 'run', 'test'],
		[PAGE],
		'--reporter=json',
	);
	assert.deepEqual(explicit, ['pnpm', '--filter', 'run', 'run', 'test', PAGE, '--reporter=json']);
	assert.equal(explicit.includes('--'), false);
	const shortFlag = appendPnpmScriptArgs(['pnpm', '-F', 'run', 'test'], [PAGE], '--reporter=json');
	assert.deepEqual(shortFlag, ['pnpm', '-F', 'run', 'test', '--', PAGE, '--reporter=json']);
});

function spawnFilteredEvidence(verificationCommand) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pnpm-evidence-'));
	const pkgDir = path.join(root, 'pkg');
	fs.mkdirSync(pkgDir);
	fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'pkg'\n");
	fs.writeFileSync(path.join(root, '.npmrc'), 'enable-pre-post-scripts=true\n');
	const pkg = {
		name: '@fixture/evidence',
		version: '1.0.0',
		scripts: { test: 'node vitest-fixture.mjs', posttest: 'node posttest.mjs' },
	};
	fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkg));
	fs.writeFileSync(path.join(pkgDir, 'vitest-fixture.mjs'), `
import path from 'node:path';
import assert from 'node:assert/strict';
const received = process.argv.slice(2);
if (received[0] === '--') received.shift();
assert.deepEqual(received, ['src/history.spec.ts', '--reporter=json']);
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
		verificationCommand,
	};
	try {
		const argv = resolveAcceptanceEvidenceCommand(task, pkg);
		const result = runCommandTool(
			{ command: argv[0], args: argv.slice(1) },
			{ worktreeDir: root, allowedPackages: ['pkg'] },
		);
		return { argv, result };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test('@ac AC-07 @case AC-07.1 shorthand pnpm test delivers the JSON reporter', () => {
	const verificationCommand = ['pnpm', '--filter', '@fixture/evidence', 'test'];
	const { argv, result } = spawnFilteredEvidence(verificationCommand);
	assert.equal(verificationCommand.includes('run'), false);
	assert.deepEqual(argv, [...verificationCommand, '--', 'src/history.spec.ts', '--reporter=json']);
	assert.equal(argv.filter((token) => token === '--').length, 1);
	assert.equal(argv.indexOf('--'), argv.indexOf('test') + 1);
	assert.equal(result.exitCode, 0, result.stderr);
	assert.match(result.stdout, /unrelated posttest/);
	assert.equal(result.testExecutionEvidence.format, 'json');
	assert.deepEqual(result.testExecutionEvidence.passedTests.map((entry) => entry.title), [
		'@ac AC-20 @case AC-20.1 returns points',
	]);
});

test('@ac AC-07 @case AC-07.2 pnpm run test delivers the JSON reporter', () => {
	const verificationCommand = ['pnpm', '--filter', '@fixture/evidence', 'run', 'test'];
	const { argv, result } = spawnFilteredEvidence(verificationCommand);
	assert.deepEqual(argv, [...verificationCommand, 'src/history.spec.ts', '--reporter=json']);
	assert.equal(argv.includes('--'), false);
	assert.equal(result.exitCode, 0, result.stderr);
	assert.match(result.stdout, /unrelated posttest/);
	assert.equal(result.testExecutionEvidence.format, 'json');
	assert.deepEqual(result.testExecutionEvidence.passedTests.map((entry) => entry.title), [
		'@ac AC-20 @case AC-20.1 returns points',
	]);
});
