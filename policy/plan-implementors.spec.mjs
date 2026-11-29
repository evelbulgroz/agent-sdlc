import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluatePolicyGate } from './policy-gate.ts';
import { parseTestCitations } from '../execution/ac-citations.ts';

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
function rejectsOutsideImplementors(t, caseId) {
	const files = violations.find(([id]) => id === caseId)?.[1];
	assert.ok(files);
	const f = fixture(t, files);
	assert.throws(f.run, error => {
		assert.equal(error.code, 'PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES');
		assert.deepEqual(error.metadata.paths, Object.keys(files).sort());
		return true;
	});
	assert.equal(fs.existsSync(path.join(f.rootDir, 'worktree')), false);
	assert.deepEqual(f.task.pathPrefixes, ['pkg/src/port.ts']);
}

test('@ac AC-01 @case AC-01.1 double casts reject outside implementors', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.1'));
});
test('@ac AC-01 @case AC-01.2 direct casts reject outside implementors', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.2'));
});
test('@ac AC-01 @case AC-01.3 implements clauses reject outside implementors', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.3'));
});
test('@ac AC-01 @case AC-01.4 multiple outside implementors are sorted', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.4'));
});
test('@ac AC-01 @case AC-01.5 TSX implementors are rejected', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.5'));
});
test('@ac AC-01 @case AC-01.6 comments do not hide real implementors', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.6'));
});
test('@ac AC-01 @case AC-01.7 template expressions retain real implementors', t => {
	assert.doesNotThrow(() => rejectsOutsideImplementors(t, 'AC-01.7'));
});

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

test('comments inside empty blocks and JSX expressions do not count as implementors', t => {
	const f = fixture(t, {
		'pkg/src/notes.ts': 'function demo() {\n // as LogPort\n}\nclass Empty { /* implements LogPort */ }',
		'pkg/src/Label.tsx': 'const label = <span>{/* as LogPort */}</span>;',
	});
	assert.equal(f.run().passed, true);
});

test('comment masking retains casts in JSX and template expressions and regex literals', t => {
	for (const source of ['const label = <span>{/* ignored */ value as LogPort}</span>;',
		'const text = `/* as LogPort */ ${value as LogPort}`;',
		'const regex = /[/*] as LogPort/;']) {
		assert.throws(fixture(t, { 'pkg/src/real.tsx': source }).run,
			error => error.code === 'PLAN_IMPLEMENTORS_OUTSIDE_PREFIXES');
	}
});

test('the implementor acceptance tests expose all seven AC-01 cases to static citation discovery', () => {
	const rows = parseTestCitations(fs.readFileSync(new URL(import.meta.url), 'utf8'), 'policy/plan-implementors.spec.mjs');
	assert.deepEqual(rows.filter(row => row.acIds.includes('AC-01')).flatMap(row => row.caseIds),
		['AC-01.1', 'AC-01.2', 'AC-01.3', 'AC-01.4', 'AC-01.5', 'AC-01.6', 'AC-01.7']);
	assert.ok(rows.filter(row => row.acIds.includes('AC-01')).every(row => row.hasAssertion && !row.noopAssertionsOnly));
});
