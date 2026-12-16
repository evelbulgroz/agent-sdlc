import assert from 'node:assert/strict';
import test from 'node:test';
import { omittedRunnableTestPaths } from './task-verification-plan.ts';

const scripts = { test: 'vitest run', 'test:e2e': 'playwright test' };

function task(authoredPaths, extra = {}) {
	return {
		taskId: 'chart',
		targetPackage: 'pkg',
		pathPrefixes: ['pkg'],
		verificationCommand: ['pnpm', '--filter', '@fixture/pkg', 'test'],
		authoredPaths,
		...extra,
	};
}

test('@ac AC-01 @case AC-01.1 a mixed unit and e2e task omits the e2e path', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(
			task(['pkg/src/page.spec.tsx', 'pkg/e2e/flow.spec.ts']),
			{ name: '@fixture/pkg', scripts },
		),
		['pkg/e2e/flow.spec.ts'],
	);
});

test('@ac AC-01 @case AC-01.2 a unit path the command runs is omitted from the result', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(task(['pkg/src/page.spec.tsx']), { name: '@fixture/pkg', scripts }),
		[],
	);
});

test('@ac AC-01 @case AC-01.3 an e2e-only task with a playwright e2e script returns that path', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(task(['pkg/e2e/flow.spec.ts']), { name: '@fixture/pkg', scripts }),
		['pkg/e2e/flow.spec.ts'],
	);
});

test('@ac AC-01 @case AC-01.4 an e2e script that uses the unit runner is not omitted', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(task(['pkg/e2e/flow.spec.ts']), {
			name: '@fixture/pkg',
			scripts: { test: 'vitest run', 'test:e2e': 'vitest run' },
		}),
		[],
	);
});

test('@ac AC-01 @case AC-01.5 a verification argument naming the e2e file removes it', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(
			task(['pkg/src/page.spec.tsx', 'pkg/e2e/flow.spec.ts'], {
				verificationCommand: ['pnpm', '--filter', '@fixture/pkg', 'test', 'e2e/flow.spec.ts'],
			}),
			{ name: '@fixture/pkg', scripts },
		),
		[],
	);
});

test('@ac AC-01 @case AC-01.6 a null selection that is not all e2e returns an empty list', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(
			{
				taskId: 'unit',
				targetPackage: 'execution',
				pathPrefixes: ['execution'],
				verificationCommand: ['pnpm', 'run', 'test:unit'],
				authoredPaths: ['execution/foo.spec.mjs'],
			},
			{},
		),
		[],
	);
});

test('@ac AC-01 @case AC-01.7 a backslash e2e path is returned with forward slashes', () => {
	assert.deepEqual(
		omittedRunnableTestPaths(
			task(['pkg/src/page.spec.tsx', 'pkg\\e2e\\flow.spec.ts']),
			{ name: '@fixture/pkg', scripts },
		),
		['pkg/e2e/flow.spec.ts'],
	);
});
