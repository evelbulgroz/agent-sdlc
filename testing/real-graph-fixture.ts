import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { SdlcWorkflowRuntime } from '../workflow/graph.ts';
import { StatusProjection } from '../cli/status-projection.ts';
import { createMockExecCli } from './test-support-cli.ts';
import { seedWorkspacePackageManifest } from './test-support-fixtures.ts';
import { FakeModelGovernor } from './fake-model-governor.ts';
import type { FakeGovernorScriptItem } from './fake-model-governor.ts';
import type { GitCliFn } from '../workflow/git-manager.ts';

export function makeRealGraphFixture(
	label: string, script: FakeGovernorScriptItem[], options: {
		execCli?: GitCliFn; preflightStatus?: string; requireAcceptanceCitation?: boolean;
		onBoundary?: (boundary: string, context: Record<string, unknown>) => Promise<void>;
		seedBase?: (rootDir: string) => void;
		evidenceSpawn?: import('../host/evidence-types.ts').EvidenceSpawn;
		canonicalRunDir?: boolean;
	} = {},
) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-real-graph-'));
	const source = path.resolve('testing/fixture-monorepo');
	fs.cpSync(source, rootDir, {
		recursive: true,
		filter: (entry) => !['tools/.agent-sdlc', 'tools/.review', 'tools/.model-usage', 'docs/specs/runs']
			.some((prefix) => path.relative(source, entry) === prefix),
	});
	const profilePath = path.join(rootDir, '.agents/sdlc-host.json');
	const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	profile.verify.coverage = { mode: 'all' };
	fs.writeFileSync(profilePath, JSON.stringify(profile));
	fs.writeFileSync(path.join(rootDir, '.gitignore'),
		'tools/.agent-sdlc/\ntools/.review/\ntools/.model-usage/\ndocs/specs/runs/\ntools/.agent-preflight-last.json\nnode_modules/\n**/dist/\n');
	seedWorkspacePackageManifest(rootDir);
	options.seedBase?.(rootDir);
	const git = (args: string[]) => execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: 'pipe' }).trim();
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	git(['add', '-A']);
	if (options.seedBase) {
		execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture'], {
			cwd: rootDir, stdio: 'pipe',
			env: { ...process.env, GIT_AUTHOR_DATE: '2026-11-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z' },
		});
	} else git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
	const baseCommitSha = git(['rev-parse', 'HEAD']);
	const runId = `2026-11-01-${label}-${crypto.randomUUID().slice(0, 8)}`;
	const runtimeDir = path.join(options.canonicalRunDir ? liveRunRoot(rootDir) : path.join(rootDir, 'tools/.agent-sdlc/test-fixtures'), runId);
	fs.mkdirSync(runtimeDir, { recursive: true });
	fs.mkdirSync(path.join(rootDir, 'docs/specs/runs'), { recursive: true });
	const store = new RuntimeStore(path.join(runtimeDir, 'runtime.sqlite'));
	const registry = new RoleRegistry({ rootDir });
	const artifacts = new ArtifactStore({ artifactsDir: path.join(runtimeDir, 'artifacts'), runtimeStore: store });
	const governor = new FakeModelGovernor(script);
	const gitCli = execFileSync as GitCliFn;
	const rawExecCli = options.execCli ?? createMockExecCli({ baseCommitSha, gitCli,
		preflightStatus: options.preflightStatus, requireAcceptanceCitation: options.requireAcceptanceCitation });
	const execCalls: { cmd: string; args: readonly string[]; opts: Record<string, unknown> }[] = [];
	const execCli: GitCliFn = (cmd, args = [], opts = {}) => {
		execCalls.push({ cmd, args, opts });
		return rawExecCli(cmd, args, opts);
	};
	const runtime = new SdlcWorkflowRuntime({
		rootDir, runtimeStore: store, artifactStore: artifacts, registry, governor, gitCli, execCli,
		onBoundary: options.onBoundary, evidenceSpawn: options.evidenceSpawn,
	});
	const projection = new StatusProjection({
		rootDir, paths: { rootDir, runId, runsRoot: path.join(rootDir, 'docs/specs/runs'),
			runtimeRoot: path.dirname(runtimeDir), runDir: runtimeDir, runtimeDir,
			databasePath: path.join(runtimeDir, 'runtime.sqlite'), artifactsDir: path.join(runtimeDir, 'artifacts'),
			statusPath: path.join(runtimeDir, 'status.json'), intentPath: path.join(runtimeDir, 'intent.md'),
			decisionsPath: path.join(runtimeDir, 'decisions.md') },
		runtimeStore: store, artifactStore: artifacts, gitCli,
	});
	return { rootDir, runId, runtimeDir, store, registry, artifacts, governor, runtime, baseCommitSha, gitCli, execCli,
		projection, execCalls,
		defaultGoal: 'Implement authorized local git landing',
		close() { store.close(); fs.rmSync(rootDir, { recursive: true, force: true }); } };
}
