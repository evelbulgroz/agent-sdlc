import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type CandidateInventoryReason = 'CANDIDATE_MISMATCH' | 'CANDIDATE_IDENTITY_MISSING';

export class CandidateInventoryError extends Error {
	readonly reason: CandidateInventoryReason;
	readonly paths: readonly string[];
	constructor(reason: CandidateInventoryReason, message: string, paths: readonly string[] = []) {
		super(message);
		this.reason = reason;
		this.paths = Object.freeze([...paths].sort());
	}
}

export interface CandidateInventory {
	readonly baseTreeSha: string;
	readonly candidateTreeSha: string;
	readonly changedPaths: readonly string[];
}

function pathsFromGit(output: string): string[] {
	return output.split('\0').filter(Boolean);
}

export function captureCandidateInventory({
	worktreeDir, baseCommitSha, targetTreeSha,
}: {
	worktreeDir: string;
	baseCommitSha: string;
	targetTreeSha: string;
}): CandidateInventory {
	if (!/^[a-f0-9]{40}$/.test(baseCommitSha) || !/^[a-f0-9]{40}$/.test(targetTreeSha)) {
		throw new CandidateInventoryError('CANDIDATE_IDENTITY_MISSING', 'A base commit and candidate tree are required');
	}
	const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
	const git = (args: string[], gitEnv: NodeJS.ProcessEnv = env): string => String(execFileSync('git', args, {
		cwd: worktreeDir, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	}));
	let tempDir: string | null = null;
	try {
		if (git(['rev-parse', 'HEAD']).trim() !== baseCommitSha) {
			throw new CandidateInventoryError('CANDIDATE_MISMATCH', 'Candidate HEAD differs from the authorized base');
		}
		const baseTreeSha = git(['rev-parse', `${baseCommitSha}^{tree}`]).trim();
		const staged = new Set(pathsFromGit(git(['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--'])));
		const unstaged = [
			...pathsFromGit(git(['diff', '--name-only', '--no-renames', '-z', '--'])),
			...pathsFromGit(git(['ls-files', '--others', '--exclude-standard', '-z'])),
		];
		const conflicts = [...new Set(unstaged.filter((file) => staged.has(file)))];
		if (conflicts.length || git(['ls-files', '-u', '-z']).length > 0) {
			throw new CandidateInventoryError('CANDIDATE_MISMATCH', 'Candidate has conflicting index and worktree changes', conflicts);
		}
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-candidate-index-'));
		const privateEnv = { ...env, GIT_INDEX_FILE: path.join(tempDir, 'index') };
		git(['read-tree', baseTreeSha], privateEnv);
		git(['add', '-A', '--', '.'], privateEnv);
		const candidateTreeSha = git(['write-tree'], privateEnv).trim();
		const changedPaths = [...new Set(pathsFromGit(git([
			'diff-tree', '-r', '--name-only', '--no-renames', '-z', baseTreeSha, candidateTreeSha,
		])))].sort();
		if (candidateTreeSha !== targetTreeSha) {
			throw new CandidateInventoryError('CANDIDATE_MISMATCH', 'Candidate worktree does not match the authorized tree', changedPaths);
		}
		return Object.freeze({ baseTreeSha, candidateTreeSha, changedPaths: Object.freeze(changedPaths) });
	} catch (error: unknown) {
		if (error instanceof CandidateInventoryError) throw error;
		throw new CandidateInventoryError('CANDIDATE_IDENTITY_MISSING', 'Unable to inspect the candidate Git tree');
	} finally {
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
	}
}
