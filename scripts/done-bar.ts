import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const resultFile = path.join(root, '.done-last.json');
const steps: ReadonlyArray<readonly [string, readonly string[]]> = [
	['pnpm', ['run', 'build']],
	['pnpm', ['run', 'typecheck']],
	['pnpm', ['run', 'test:unit']],
	['node', ['cli/cli.ts', 'reliability', 'replay']],
];
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

const sha = git('rev-parse', 'HEAD');
const clean = git('status', '--porcelain') === '';
fs.rmSync(resultFile, { force: true });
for (const [command, args] of steps) {
	console.log(`done-bar: ${command} ${args.join(' ')}`);
	const { status } = spawnSync(command, args, { cwd: root, stdio: 'inherit' });
	if (status !== 0) {
		console.error(`done-bar: RESULT status=FAIL step="${command} ${args.join(' ')}" sha=${sha}`);
		process.exit(1);
	}
}
// A dirty tree ran the bar but proves nothing about HEAD, so the pre-push hook must not accept it.
fs.writeFileSync(resultFile, `${JSON.stringify({ sha, clean, status: 'OK', at: new Date().toISOString() })}\n`);
console.log(`done-bar: RESULT status=OK sha=${sha} canonical=${clean}`);
process.exit(clean ? 0 : 2);
