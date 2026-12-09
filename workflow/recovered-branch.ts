import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';

export function checkoutRecordedBranch({
	worktreeDir, rootDir, branchName, baseCommitSha, gitCli,
}: {
	worktreeDir: string;
	rootDir: string;
	branchName: string;
	baseCommitSha: string;
	gitCli: GitCliFn;
}): { branchName: string; created: false; reused: true } {
	const options = { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
	const ref = `refs/heads/${branchName}`;
	const readRef = () => String(gitCli('git', ['rev-parse', '--verify', ref], options)).trim();
	try {
		if (readRef() !== baseCommitSha) throw new Error('recorded branch no longer points to its base');
		gitCli('git', ['checkout', branchName], { ...options, cwd: worktreeDir });
		if (readRef() !== baseCommitSha) throw new Error('recorded branch changed during checkout');
	} catch (error: unknown) {
		throw new SdlcError(
			'BRANCH_ALREADY_EXISTS',
			`Cannot safely reuse recorded branch '${branchName}': ${error instanceof Error ? error.message : String(error)}`,
			{ branchName },
			{ cause: error },
		);
	}
	return { branchName, created: false, reused: true };
}
