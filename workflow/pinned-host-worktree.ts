// Disposable detached worktrees for one host-preflight phase. Discard already owns both paths.
import fs from 'node:fs';
import path from 'node:path';
import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';

const OWNED = new Set(['worktree', 'worktrees/integration']);

function gitText(gitCli: GitCliFn, args: readonly string[], cwd: string): string {
	const result = gitCli('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	return (typeof result === 'string' ? result : result.toString('utf8')).trim();
}

function registeredWorktrees(rootDir: string, gitCli: GitCliFn): Set<string> {
	const result = gitCli('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	const output = typeof result === 'string' ? result : result.toString('utf8');
	return new Set(output.split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length)));
}

function unusable(message: string): never {
	throw new SdlcError('TASK_EXECUTION_FAILED', message, { reason: 'PINNED_HOST_PREFLIGHT_UNUSABLE', stage: 'worktree' });
}

function removeRegistered(rootDir: string, gitCli: GitCliFn, worktreeDir: string): string | null {
	let listed: Set<string>;
	try {
		listed = registeredWorktrees(rootDir, gitCli);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	if (!listed.has(worktreeDir)) return null;
	try {
		gitCli('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return fs.existsSync(worktreeDir) ? `Worktree remained at ${worktreeDir}` : null;
}

export async function withPinnedHostWorktree<T>({
	rootDir, runDir, relativePath, baseCommitSha, treeSha, gitCli, body,
}: {
	rootDir: string;
	runDir: string;
	relativePath: 'worktree' | 'worktrees/integration';
	baseCommitSha: string;
	treeSha: string;
	gitCli: GitCliFn;
	body: (worktreeDir: string) => Promise<T>;
}): Promise<{ value: T; removalError: string | null }> {
	if (!OWNED.has(relativePath)) unusable('Host preflight worktree path is not owned by discard');
	const worktreeDir = path.resolve(runDir, relativePath);
	let listed: Set<string>;
	try {
		listed = registeredWorktrees(rootDir, gitCli);
	} catch (error) {
		unusable(error instanceof Error ? error.message : 'Host preflight could not list worktrees');
	}
	if (fs.existsSync(worktreeDir) && !listed.has(worktreeDir)) {
		unusable('Host preflight worktree is not registered with this repository');
	}
	if (listed.has(worktreeDir)) {
		const removed = removeRegistered(rootDir, gitCli, worktreeDir);
		if (removed || fs.existsSync(worktreeDir)) unusable(removed ?? 'Host preflight could not remove the previous worktree');
	}
	fs.mkdirSync(path.dirname(worktreeDir), { recursive: true, mode: 0o700 });
	try {
		gitCli('git', ['worktree', 'add', '--detach', worktreeDir, baseCommitSha], {
			cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
		});
	} catch (error) {
		removeRegistered(rootDir, gitCli, worktreeDir);
		unusable(error instanceof Error ? error.message : 'Host preflight could not add a worktree');
	}
	try {
		const head = gitText(gitCli, ['rev-parse', 'HEAD'], worktreeDir).trim();
		const baseTree = gitText(gitCli, ['rev-parse', `${baseCommitSha}^{tree}`], rootDir).trim();
		if (head !== baseCommitSha) unusable('Host preflight worktree HEAD is not the authorized base');
		if (treeSha !== baseTree) {
			gitCli('git', ['read-tree', '--reset', '-u', treeSha], { cwd: worktreeDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
		}
		const appliedHead = gitText(gitCli, ['rev-parse', 'HEAD'], worktreeDir).trim();
		const appliedTree = gitText(gitCli, ['write-tree'], worktreeDir).trim();
		if (appliedHead !== baseCommitSha || appliedTree !== treeSha) {
			unusable('Host preflight worktree does not match the requested tree');
		}
		const value = await body(worktreeDir);
		return { value, removalError: removeRegistered(rootDir, gitCli, worktreeDir) };
	} catch (error) {
		removeRegistered(rootDir, gitCli, worktreeDir);
		throw error;
	}
}
