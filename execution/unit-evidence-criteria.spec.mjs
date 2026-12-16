import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveTaskVerificationContext } from './task-verification-plan.ts';

const UNIT = 'frontends/example/src/ui/Page.spec.tsx';
const E2E = 'frontends/example/e2e/session-actions.spec.ts';
const CRITERION = 'AC-08: Charts render. Given a selection. Then the grid holds. Cases: AC-08.1: unit order; AC-08.6: two tracks.';
const UNIT_TITLE = '@ac AC-08 @case AC-08.1 shows order';
const E2E_TITLE = '@ac AC-08 @case AC-08.6 two tracks';
const FILTER = ['pnpm', '--filter', '@fixture/example', 'test'];

function writeSpec(root, relativePath, title) {
	const full = path.join(root, relativePath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, `import { expect, it } from 'vitest';\nit(${JSON.stringify(title)}, () => { expect(1).toBe(1); });\n`);
}

function context(root) {
	const dir = path.join(root, 'frontends/example');
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
		name: '@fixture/example',
		scripts: { test: 'vitest run' },
	}));
	return resolveTaskVerificationContext({
		task: {
			taskId: 'mixed',
			targetPackage: 'frontends/example',
			pathPrefixes: ['frontends/example'],
			authoredPaths: [UNIT, E2E],
			verificationCommand: FILTER,
		},
		worktreeDir: root,
		acceptanceCriteria: [CRITERION],
	});
}

function invoke(validator, command) {
	const stdout = JSON.stringify({
		testResults: [{
			name: UNIT,
			assertionResults: [{ status: 'passed', title: UNIT_TITLE, fullName: UNIT_TITLE }],
		}],
	});
	return validator({
		state: {
			lastSubstantiveWriteStep: 1,
			toolHistory: [{
				toolName: 'run_allowlisted_command',
				stepIndex: 2,
				parameters: { command: command[0], args: command.slice(1) },
				result: { exitCode: 0, stdout, stderr: '' },
			}],
		},
	});
}

test('a case cited only in an omitted e2e file is not a unit requirement', () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-e2e-case-'));
	try {
		writeSpec(root, UNIT, UNIT_TITLE);
		writeSpec(root, E2E, E2E_TITLE);
		const ctx = context(root);
		assert.equal(ctx.acceptanceEvidenceCommand.includes('e2e/session-actions.spec.ts'), false);
		const covered = invoke(ctx.completionValidator, ctx.acceptanceEvidenceCommand);
		assert.equal(covered.pass, true);
		assert.deepEqual(covered.coverage.uncoveredCaseIds, []);
		assert.deepEqual(covered.coverage.notExecutedCaseIds, []);
		writeSpec(root, E2E, 'browser without the case');
		const missing = invoke(ctx.completionValidator, ctx.acceptanceEvidenceCommand);
		assert.equal(missing.pass, false);
		assert.deepEqual(missing.coverage.uncoveredCaseIds, ['AC-08.6']);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
