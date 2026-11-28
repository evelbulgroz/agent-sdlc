import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluatePolicyGate } from './policy-gate.ts';

function fixture(t, files, overrides = {}, port = 'export interface LogPort { read(): void }') {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-implementors-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	for (const [file, text] of Object.entries({ 'pkg/src/port.ts': port, ...files })) {
		fs.mkdirSync(path.dirname(path.join(rootDir, file)), { recursive: true });
		fs.writeFileSync(path.join(rootDir, file), text);
	}
	const task = { taskId: 'port', targetPackage: 'pkg', authoredPaths: ['pkg/src/port.ts'],
		pathPrefixes: ['pkg/src/port.ts'], dependsOn: [], ...overrides };
	const options = {
		rootDir, taskPlan: { tasks: [task], integrationOrder: ['port'] },
		workspacePackages: {
			packageMap: new Map([['@fixture/pkg', { packagePath: 'pkg', pkgJson: { name: '@fixture/pkg' } }]]),
			pathToPackage: new Map([['pkg', '@fixture/pkg']]),
		},
	};
	return { rootDir, task, run: () => evaluatePolicyGate(options) };
}

const violations = [
	['AC-01.1', { 'pkg/src/fake-ports.ts': 'const fake = {} as unknown as LogPort;' }],
	['AC-01.2', { 'pkg/src/fake-ports.ts': 'const fake = {} as LogPort;' }],
	['AC-01.3', { 'pkg/src/memory.ts': 'class Memory implements LogPort {}' }],
	['AC-01.4', { 'pkg/src/memory.ts': 'class Memory implements LogPort {}',
		'pkg/src/fake-ports.ts': 'const fake = {} as LogPort;' }],
	['AC-01.5', { 'pkg/src/View.tsx': 'const view = value as LogPort;' }],
	['AC-01.6', { 'pkg/src/fake-ports.ts': '// as LogPort\nconst fake = {} as LogPort;' }],
	['AC-01.7', { 'pkg/src/fake-ports.ts': 'const text = `value ${ {} as LogPort }`;' }],
];
for (const [caseId, files] of violations) {
	test(`@ac AC-01 @case ${caseId} outside implementors are sorted and rejected before workspace creation`, t => {
		const f = fixture(t, files);
		assert.throws(f.run, error => {
			assert.equal(error.code, 'PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES');
			assert.deepEqual(error.metadata.paths, Object.keys(files).sort());
			return true;
		});
		assert.equal(fs.existsSync(path.join(f.rootDir, 'worktree')), false);
		assert.deepEqual(f.task.pathPrefixes, ['pkg/src/port.ts']);
	});
}

test('@ac AC-02 @case AC-02.1 authorized implementors pass', t => {
	const f = fixture(t, { 'pkg/src/fake.ts': 'const fake = {} as LogPort;' }, { pathPrefixes: ['pkg/src'] });
	assert.equal(f.run().passed, true);
});

test('@ac AC-02 @case AC-02.2 bare parameter annotations pass', t => {
	const f = fixture(t, { 'pkg/src/caller.ts': 'function take(port: LogPort) {}' });
	assert.equal(f.run().passed, true);
});

test('@ac AC-02 @case AC-02.3 declarations and dependency or build directories are excluded', t => {
	const f = fixture(t, {
		'pkg/src/types.d.ts': 'const fake = {} as unknown as LogPort;',
		'pkg/node_modules/stub.ts': 'const fake = {} as unknown as LogPort;',
		'pkg/dist/stub.ts': 'const fake = {} as LogPort;',
	});
	assert.equal(f.run().passed, true);
});

test('@ac AC-02 @case AC-02.4 comments strings template quasis and JSX text are masked', t => {
	const f = fixture(t, {
		'pkg/src/notes.ts': '// as unknown as LogPort\n/* implements LogPort */\n' +
			'const text = "as LogPort"; const template = `implements LogPort`;\n' +
			'const interpolated = `as LogPort ${value} implements LogPort ${other} as unknown as LogPort`;',
		'pkg/src/Label.tsx': 'const label = <span>as LogPort implements LogPort</span>;',
	});
	assert.equal(f.run().passed, true);
});

test('authored implementors and plans without authored paths pass', t => {
	for (const overrides of [{ authoredPaths: ['pkg/src/port.ts', 'pkg/src/fake.ts'] }, { authoredPaths: [] },
		{ authoredPaths: undefined }]) {
		assert.equal(fixture(t, { 'pkg/src/fake.ts': 'const fake = {} as LogPort;' }, overrides).run().passed, true);
	}
});

test('masked interface declarations do not start a scan and identifier boundaries are exact', t => {
	for (const port of ['// export interface LogPort {}\n', 'const text = "export interface LogPort";']) {
		assert.equal(fixture(t, { 'pkg/src/fake.ts': 'const fake = {} as LogPort;' }, {}, port).run().passed, true);
	}
	assert.equal(fixture(t, {
		'pkg/src/not-a-match.ts': 'const a = {} as LogPortExtra; const b = {} as LogPort$; const cas LogPort = 1;',
	}).run().passed, true);
});
