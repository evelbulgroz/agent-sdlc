import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { liveRunRoot } from '../../persistence/run-paths.ts';
import {
	DISCARDABLE_STATES, discardStatus, readRunDiscard, type RunDiscardReceipt, writeRunDiscard,
} from '../../persistence/run-discard-record.ts';
import { underRunMutation } from '../../persistence/run-mutation-lock.ts';
import { assertRunQuiescent } from '../../persistence/run-quiescence.ts';
import { assertSafeQualityPath } from '../../persistence/quality-storage.ts';
import { readRegisteredQualityWorktrees } from '../../persistence/quality-worktree-reader.ts';
import { readRecordedRun, type RecordedRun } from '../../persistence/run-retention.ts';
import { SdlcError } from '../../policy/errors.ts';
import type { GitCliFn } from '../../workflow/git-manager.ts';
import { type ParsedArguments, requiredValue } from '../arguments.ts';

function gitRegisteredWorktrees(rootDir: string, gitCli: GitCliFn): Set<string> {
	const output = gitCli('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: rootDir, encoding: 'utf8' });
	return new Set(String(output).split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice(9)));
}

function existingPath(candidate: string): boolean {
	try {
		fs.lstatSync(candidate);
		return true;
	} catch (error) {
		if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
		throw error;
	}
}

function ownedWorktrees(run: RecordedRun, registered: Set<string>): RunDiscardReceipt['worktrees'] {
	const quality = readRegisteredQualityWorktrees(run.runDir);
	if (quality.some(entry => entry.runId !== run.runId)) {
		throw new SdlcError('WORKTREE_FAILED', 'Worktree registry has foreign ownership');
	}
	const declared = new Set([
		'worktree', 'worktrees/integration',
		...run.dagTasks.map(task => task.worktree_subdir),
		...quality.map(entry => entry.relativePath),
	]);
	const candidates = [...declared].filter(id => existingPath(assertSafeQualityPath(run.runDir, id)));
	const worktreeRoot = path.join(run.runDir, 'worktrees');
	const verifyContainer = (relativePath: string): void => {
		if (candidates.includes(relativePath)) return;
		const directory = assertSafeQualityPath(run.runDir, relativePath);
		if (!fs.lstatSync(directory).isDirectory()) throw new SdlcError('WORKTREE_FAILED', 'Run contains an unowned worktree entry');
		const entries = fs.readdirSync(directory);
		if (entries.length && !candidates.some(id => id.startsWith(`${relativePath}/`))) {
			throw new SdlcError('WORKTREE_FAILED', 'Run contains an unowned worktree directory');
		}
		for (const child of entries) verifyContainer(`${relativePath}/${child}`);
	};
	if (existingPath(worktreeRoot)) verifyContainer('worktrees');
	return candidates.sort().map(relativePath => {
		const candidate = assertSafeQualityPath(run.runDir, relativePath);
		const stat = fs.lstatSync(candidate, { bigint: true });
		if (!stat.isDirectory() || !registered.has(candidate)) {
			throw new SdlcError('WORKTREE_FAILED', 'Run worktree is not registered with this repository');
		}
		return { path: relativePath, device: String(stat.dev), inode: String(stat.ino) };
	});
}

function removeEmptyContainers(runDir: string, worktree: string): void {
	if (!worktree.startsWith('worktrees/')) return;
	for (let parent = path.posix.dirname(worktree); parent !== '.'; parent = path.posix.dirname(parent)) {
		const directory = assertSafeQualityPath(runDir, parent);
		try {
			fs.rmdirSync(directory);
		} catch (error) {
			if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
			return;
		}
	}
}

function beginDiscard(rootDir: string, run: RecordedRun, registered: Set<string>): RunDiscardReceipt {
	const state = DISCARDABLE_STATES.safeParse(run.state);
	if (!state.success) throw new SdlcError('INVALID_INPUT', `Cannot discard a run in ${run.state}`);
	const db = new DatabaseSync(run.databasePath, { readOnly: true });
	try {
		const delivered = db.prepare(`SELECT 1 FROM events WHERE run_id = ?
			AND event_type IN ('GIT_COMMITTED','GIT_PUSHED','GIT_PR_OPENED','RUN_COMPLETED') LIMIT 1`).get(run.runId);
		const commit = db.prepare('SELECT 1 FROM git_commits WHERE run_id = ? LIMIT 1').get(run.runId);
		if (delivered || commit || run.branchName) throw new SdlcError('INVALID_INPUT', 'Cannot discard a delivered run');
		const row = z.object({ runtime_revision: z.number().int().nonnegative() }).parse(
			db.prepare('SELECT runtime_revision FROM runs WHERE run_id = ?').get(run.runId));
		const worktrees = ownedWorktrees(run, registered);
		const receipt: RunDiscardReceipt = {
			schemaVersion: '1.0.0', runId: run.runId, previousState: state.data,
			runtimeRevision: row.runtime_revision, candidateTree: run.targetTreeSha,
			requestedAt: new Date().toISOString(), completedAt: null, worktrees,
			pending: worktrees.map(worktree => worktree.path), cleanupReason: null,
		};
		writeRunDiscard(rootDir, receipt);
		return receipt;
	} finally {
		db.close();
	}
}

export function discardRun(
	parsed: ParsedArguments,
	{ rootDir, gitCli = execFileSync }: { rootDir: string; gitCli?: GitCliFn },
) {
	if (!parsed.booleans.has('--confirm')) throw new SdlcError('INVALID_INPUT', 'shell discard requires --confirm');
	const runId = requiredValue(parsed, '--run');
	return underRunMutation(rootDir, runId, () => {
		const existing = readRunDiscard(rootDir, runId);
		if (existing?.completedAt) return discardStatus(existing);
		const run = readRecordedRun(path.join(liveRunRoot(rootDir), runId), runId);
		if (!run) throw new SdlcError('RUN_NOT_FOUND', `Run ${runId} is not available`);
		assertRunQuiescent(rootDir, run);
		if (existing && existing.runtimeRevision !== run.runtimeRevision) {
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Runtime changed after the discard intent was recorded');
		}
		const registered = gitRegisteredWorktrees(rootDir, gitCli);
		const receipt = existing ?? beginDiscard(rootDir, run, registered);
		const pending = receipt.pending.filter(id => {
			try {
				const target = assertSafeQualityPath(run.runDir, id);
				if (!existingPath(target)) {
					if (registered.has(target)) return true;
					removeEmptyContainers(run.runDir, id);
					return false;
				}
				const owned = receipt.worktrees.find(worktree => worktree.path === id);
				const stat = fs.lstatSync(target, { bigint: true });
				if (!registered.has(target) || !owned || !stat.isDirectory() ||
					owned.device !== String(stat.dev) || owned.inode !== String(stat.ino)) return true;
				gitCli('git', ['worktree', 'remove', '--force', target], { cwd: rootDir, encoding: 'utf8' });
				if (existingPath(target)) return true;
				removeEmptyContainers(run.runDir, id);
				return false;
			} catch {
				return true;
			}
		});
		const result: RunDiscardReceipt = {
			...receipt, pending,
			completedAt: pending.length ? null : new Date().toISOString(),
			cleanupReason: pending.length ? 'worktree-removal-unverified' : null,
		};
		writeRunDiscard(rootDir, result);
		return discardStatus(result);
	});
}
