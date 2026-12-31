import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discardRun } from '../cli/commands/discard.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent } from '../policy/contracts.ts';
import { writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { runProcessGroup } from '../execution/host-command-environment.ts';
import { hydrateWorktree } from './hydration.ts';
import { withPinnedHostWorktree } from './pinned-host-worktree.ts';

const gitCli = (command, args, options) => execFileSync(command, args, options);

function repo() {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-host-worktree-'));
	const git = (args) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.writeFileSync(path.join(rootDir, 'README.md'), 'base\n');
	git(['add', 'README.md']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = git(['rev-parse', 'HEAD']);
	const baseTree = git(['rev-parse', 'HEAD^{tree}']);
	return { rootDir, git, base, baseTree };
}

test('a base tree with no changes yields a verified worktree that is removed afterwards', async () => {
	const { rootDir, base, baseTree } = repo();
	const runDir = path.join(rootDir, 'run');
	try {
		const { value, removalError } = await withPinnedHostWorktree({
			rootDir, runDir, relativePath: 'worktree', baseCommitSha: base, treeSha: baseTree, gitCli,
			body: async worktreeDir => {
				const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, encoding: 'utf8' }).trim();
				const tree = execFileSync('git', ['write-tree'], { cwd: worktreeDir, encoding: 'utf8' }).trim();
				return { head, tree, worktreeDir };
			},
		});
		assert.equal(removalError, null);
		assert.deepEqual({ head: value.head, tree: value.tree }, { head: base, tree: baseTree });
		assert.equal(fs.existsSync(value.worktreeDir), false);
	} finally {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}
});

test('the candidate tree is applied without moving HEAD', async () => {
	const { rootDir, git, base, baseTree } = repo();
	const runDir = path.join(rootDir, 'run');
	fs.writeFileSync(path.join(rootDir, 'README.md'), 'changed\n');
	git(['add', 'README.md']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'change']);
	const treeSha = git(['rev-parse', 'HEAD^{tree}']);
	git(['reset', '--hard', base]);
	try {
		const { value } = await withPinnedHostWorktree({
			rootDir, runDir, relativePath: 'worktrees/integration', baseCommitSha: base, treeSha, gitCli,
			body: async worktreeDir => ({
				head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, encoding: 'utf8' }).trim(),
				tree: execFileSync('git', ['write-tree'], { cwd: worktreeDir, encoding: 'utf8' }).trim(),
				text: fs.readFileSync(path.join(worktreeDir, 'README.md'), 'utf8'),
			}),
		});
		assert.notEqual(treeSha, baseTree);
		assert.deepEqual(value, { head: base, tree: treeSha, text: 'changed\n' });
		assert.equal(fs.existsSync(path.join(runDir, 'worktrees/integration')), false);
	} finally {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}
});

test('an unregistered leftover stops the phase and a listed leftover is replaced', async () => {
	const { rootDir, base, baseTree } = repo();
	const runDir = path.join(rootDir, 'run');
	const leftover = path.join(runDir, 'worktree');
	fs.mkdirSync(leftover, { recursive: true });
	fs.writeFileSync(path.join(leftover, 'keep'), 'local\n');
	await assert.rejects(() => withPinnedHostWorktree({
		rootDir, runDir, relativePath: 'worktree', baseCommitSha: base, treeSha: baseTree, gitCli, body: async () => assert.fail('started'),
	}), error => error.metadata.stage === 'worktree');
	assert.equal(fs.readFileSync(path.join(leftover, 'keep'), 'utf8'), 'local\n');
	fs.rmSync(leftover, { recursive: true, force: true });
	execFileSync('git', ['worktree', 'add', '--detach', leftover, base], { cwd: rootDir });
	fs.writeFileSync(path.join(leftover, 'stale'), 'old\n');
	const { value } = await withPinnedHostWorktree({
		rootDir, runDir, relativePath: 'worktree', baseCommitSha: base, treeSha: baseTree, gitCli,
		body: async worktreeDir => fs.existsSync(path.join(worktreeDir, 'stale')),
	});
	assert.equal(value, false);
	fs.rmSync(rootDir, { recursive: true, force: true });
});

test('a failed hydration step names its stage and the deadline kills the process group first', async () => {
	const { rootDir, base, baseTree } = repo();
	const runDir = path.join(rootDir, 'run');
	const sourceRoot = path.join(rootDir, 'source');
	fs.mkdirSync(sourceRoot, { recursive: true });
	fs.writeFileSync(path.join(sourceRoot, 'copied.txt'), 'from-source\n');
	writeSyntheticHostProfile(rootDir, {
		hydration: { installArgv: ['true'], untrackedCopies: [{ source: 'copied.txt', target: 'copied.txt' }] },
	});
	const profile = loadHostProfile(rootDir);
	try {
		const { value } = await withPinnedHostWorktree({
			rootDir, runDir, relativePath: 'worktree', baseCommitSha: base, treeSha: baseTree, gitCli,
			body: async worktreeDir => {
				await hydrateWorktree({
					worktreeDir, profile, sourceRoot, runner: () => '', allowedPackages: [],
				});
				return fs.readFileSync(path.join(worktreeDir, 'copied.txt'), 'utf8');
			},
		});
		assert.equal(value, 'from-source\n');
		const order = [];
		await assert.rejects(() => withPinnedHostWorktree({
			rootDir, runDir, relativePath: 'worktree', baseCommitSha: base, treeSha: baseTree, gitCli,
			body: async worktreeDir => {
				const killed = await runProcessGroup({
					argv: ['sleep', '30'], cwd: worktreeDir, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
					timeoutMs: 200, signal: AbortSignal.timeout(5_000),
				});
				order.push(killed.timedOut ? 'killed' : 'ran', fs.existsSync(worktreeDir) ? 'present' : 'gone');
				await hydrateWorktree({
					worktreeDir, profile, sourceRoot, allowedPackages: [],
					runner: () => { throw Object.assign(new Error('install failed'), { stderr: 'boom' }); },
				});
			},
		}), error => error.code === 'HYDRATION_FAILED' && error.metadata.step === 'install');
		assert.deepEqual(order, ['killed', 'present']);
		assert.equal(fs.existsSync(path.join(runDir, 'worktree')), false);
	} finally {
		fs.rmSync(rootDir, { recursive: true, force: true });
	}
});

test('shell discard removes a worktree left at the owned path', () => {
	const { rootDir, base } = repo();
	const runId = `2026-12-31-host-wt-${Math.random().toString(16).slice(2, 8)}`;
	writeSyntheticHostProfile(rootDir, { stateDir: '.agent-sdlc' });
	const runDir = path.join(liveRunRoot(rootDir), runId);
	fs.mkdirSync(runDir, { recursive: true });
	const store = new RuntimeStore(path.join(runDir, 'runtime.sqlite'));
	const state = {
		schemaVersion: '1.0.0', runId, threadId: 'thread-a', runtimeRevision: 0, state: 'FAILED',
		goalArtifact: 'a'.repeat(64), draftArtifact: null, draftHash: null, taskManifestArtifact: null, taskManifestHash: null,
		completeness: { complete: false, missingFields: [], ambiguousFields: [] }, pendingInterruptId: null, approvedSpecHash: null,
		modelOperations: [], workflowHash: 'a'.repeat(64), roleHash: 'a'.repeat(64), promptPolicyHash: 'a'.repeat(64),
		capabilitySetHash: 'a'.repeat(64), evaluatorSetHash: 'a'.repeat(64), completenessHash: null, activeModelOperationId: null,
		activeProposalArtifact: null, interviewRound: 0, specApprovalAttempt: 0, specCriticRepairPending: false, taskPlanFrozen: false,
		createdAt: '2026-12-31T00:00:00.000Z', updatedAt: '2026-12-31T00:00:00.000Z',
	};
	store.initializeRun(state, createEvent({
		eventType: 'RUN_INITIALIZED', runId, runtimeRevision: 0, state, causalId: 'initialize',
		input: { goalArtifact: state.goalArtifact }, output: { draftArtifact: null },
		payload: { goalArtifact: state.goalArtifact, draftArtifact: null }, now: new Date(state.createdAt),
	}));
	new ArtifactStore({ runtimeStore: store, artifactsDir: path.join(runDir, 'artifacts') });
	const worktreeDir = path.join(runDir, 'worktree');
	execFileSync('git', ['worktree', 'add', '--detach', worktreeDir, base], { cwd: rootDir });
	store.close();
	const status = discardRun({
		command: 'discard', values: new Map([['--run', runId]]), booleans: new Set(['--confirm']),
	}, { rootDir, gitCli });
	assert.equal(fs.existsSync(worktreeDir), false);
	assert.equal(status.discard.pending.length, 0);
	fs.rmSync(rootDir, { recursive: true, force: true });
});
