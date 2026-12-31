import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPreparationWithPrerequisites } from './prerequisite-preparation.ts';
import { ROLE_COMMAND_TIMEOUT_MS } from './tool-commands.ts';
import { runVerificationPreparation } from './verification-preparation.ts';

const step = { id: 'build', packagePath: 'pkg', argv: ['pnpm', 'run', 'build'], outputPathPrefixes: ['dist'] };

function root() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-preparation-deadline-'));
}

test('a build gets at most the time left and does not start when none is left', () => {
	const worktreeDir = root();
	try {
		fs.mkdirSync(path.join(worktreeDir, 'pkg'));
		const blocked = runVerificationPreparation({
			execCli: () => assert.fail('no time left'), worktreeDir, runId: 'run', taskId: 'task', steps: [step],
			preparationPolicyHash: 'a'.repeat(64), selectionHash: 'b'.repeat(64), timeoutMs: 60_000, remainingMs: () => 0,
		});
		assert.equal(blocked.ok, false);
		assert.equal(blocked.reason, 'timeout');
		let seen = 0;
		const clamped = runVerificationPreparation({
			execCli: (_command, _args, options) => { seen = options.timeout; fs.mkdirSync(path.join(worktreeDir, 'pkg/dist')); return ''; },
			worktreeDir, runId: 'run', taskId: 'task', steps: [step],
			preparationPolicyHash: 'a'.repeat(64), selectionHash: 'b'.repeat(64), timeoutMs: 60_000, remainingMs: () => 5_000,
		});
		assert.equal(clamped.ok, true);
		assert.equal(seen, 5_000);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('without a remaining callback a build keeps its current timeout', () => {
	const worktreeDir = root();
	try {
		fs.mkdirSync(path.join(worktreeDir, 'pkg/dist'), { recursive: true });
		let seen = 0;
		runVerificationPreparation({
			execCli: (_command, _args, options) => { seen = options.timeout; return ''; },
			worktreeDir, runId: 'run', taskId: 'task', steps: [step],
			preparationPolicyHash: 'a'.repeat(64), selectionHash: 'b'.repeat(64),
		});
		assert.equal(seen, ROLE_COMMAND_TIMEOUT_MS);
		runVerificationPreparation({
			execCli: (_command, _args, options) => { seen = options.timeout; return ''; },
			worktreeDir, runId: 'run', taskId: 'task', steps: [step],
			preparationPolicyHash: 'a'.repeat(64), selectionHash: 'b'.repeat(64), timeoutMs: 12_000,
		});
		assert.equal(seen, 12_000);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('an isolated prerequisite does not start when no time is left', () => {
	const worktreeDir = root();
	try {
		const prerequisite = {
			id: 'setup', packagePath: 'pkg', argv: ['pnpm', 'test'], outputPathPrefixes: ['generated'],
			requiredOutputs: ['generated/config.json'], runtimePaths: ['/usr/bin/env'], dependencyPaths: [],
		};
		const result = runPreparationWithPrerequisites({
			execCli: () => assert.fail('builds already finished'), worktreeDir, runId: 'run', taskId: 'task',
			authorizedPolicyHash: 'a'.repeat(64), frozenSelectionHash: 'b'.repeat(64), planTasks: [], scope: 'task',
			remainingMs: () => 0,
		}, {
			steps: [], selectionHash: 'b'.repeat(64), prerequisites: [prerequisite],
		}, () => ({ ok: true, reason: null, output: '', evidence: null, steps: [] }));
		assert.equal(result.ok, false);
		assert.equal(result.reason, 'timeout');
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});
