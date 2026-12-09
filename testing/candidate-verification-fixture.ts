import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function initializeCandidateFixture(worktreeDir: string): { baseCommitSha: string; targetTreeSha: string } {
	fs.mkdirSync(worktreeDir, { recursive: true });
	const git = (args: string[]) => execFileSync('git', args, { cwd: worktreeDir, encoding: 'utf8', stdio: 'pipe' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.appendFileSync(path.join(worktreeDir, '.gitignore'),
		'\ntools/.agent-preflight-last.json\nbuild/verify.json\nnode_modules/\n**/dist/\n.hydration-fingerprint.json\n');
	git(['add', '-A']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
	return { baseCommitSha: git(['rev-parse', 'HEAD']), targetTreeSha: git(['rev-parse', 'HEAD^{tree}']) };
}
