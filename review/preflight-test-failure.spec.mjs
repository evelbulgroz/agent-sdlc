import assert from 'node:assert/strict';
import test from 'node:test';
import { boundTestFailure, classifyIntegrationDiagnostics, validIntegrationDiagnostics } from './integration-diagnostics.ts';

const diagnostic = () => ({
	schemaVersion: '1',
	testFailure: {
		pass: false,
		paths: ['pkg/src/a.ts', 'pkg/src/b.ts'],
		testFile: 'pkg/test/a.spec.ts',
		candidateTreeSha: 'a'.repeat(40),
		failedArgv: ['pnpm', 'run', 'test'],
	},
});

test('@ac AC-01 @case AC-01.1 classifies a closed test failure without authorizing repair', () => {
	const value = diagnostic();
	assert.deepEqual(validIntegrationDiagnostics({ integrationDiagnostics: value }), value);
	assert.deepEqual(classifyIntegrationDiagnostics(value), {
		category: 'test_failure', targetPaths: ['pkg/src/a.ts', 'pkg/src/b.ts'],
	});
});

test('@ac AC-01 @case AC-01.2 rejects malformed or unsafe test failure fields', () => {
	for (const change of [
		{ pass: true }, { paths: [] }, { paths: ['pkg/src/b.ts', 'pkg/src/a.ts'] },
		{ paths: ['pkg/src/a.ts', 'pkg/src/a.ts'] }, { paths: ['../outside.ts'] },
		{ paths: ['/absolute.ts'] }, { paths: ['pkg/./a.ts'] },
		{ testFile: 'pkg/../outside.ts' }, { candidateTreeSha: 'A'.repeat(40) },
		{ candidateTreeSha: 'a'.repeat(39) }, { failedArgv: [] }, { failedArgv: [''] },
		{ unexpected: true },
	]) {
		const value = diagnostic();
		Object.assign(value.testFailure, change);
		assert.equal(validIntegrationDiagnostics({ integrationDiagnostics: value }), null);
		assert.equal(classifyIntegrationDiagnostics(value).category, 'unclassified');
	}
});

test('@ac AC-01 @case AC-01.3 mixed diagnostics do not classify as a semantic test failure', () => {
	const value = { ...diagnostic(), coverageFloor: { pass: false, paths: ['pkg/src/a.ts'] } };
	assert.equal(classifyIntegrationDiagnostics(value).category, 'coverage_floor_regression');
	const passingFloor = { ...diagnostic(), coverageFloor: { pass: true } };
	assert.equal(classifyIntegrationDiagnostics(passingFloor).category, 'unclassified');
});

test('@ac AC-01 @case AC-01.1 binds a completed failure to the actual candidate and argv', () => {
	const value = diagnostic();
	const execution = { candidateTreeSha: 'a'.repeat(40), failedArgv: ['pnpm', 'run', 'test'], exitCode: 1, signal: null, infrastructureFailure: false };
	assert.deepEqual(boundTestFailure(value, execution), value.testFailure);
	for (const change of [
		{ candidateTreeSha: 'b'.repeat(40) }, { candidateTreeSha: '' },
		{ failedArgv: ['pnpm', 'run', 'other'] }, { exitCode: 0 },
		{ exitCode: null }, { signal: 'SIGTERM' }, { infrastructureFailure: true },
	]) assert.equal(boundTestFailure(value, { ...execution, ...change }), null);
	assert.equal(boundTestFailure({ ...value, clones: [] }, execution), null);
});
