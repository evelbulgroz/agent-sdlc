import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createLauncherHostCommand } from '../execution/host-command-environment.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { billingProposal, reachSpecApproved } from './graph-fixtures.ts';
import { makeRealGraphFixture } from './real-graph-fixture.ts';
import { create, newPath, setup } from './pinned-codex-setup-fixture.mjs';
import { configurePinnedEvidencePlan, exercisePinnedCodexGraph } from './pinned-codex-workflow-fixture.mjs';
import { bindQualityFixture } from './pinned-preflight-fixture.mjs';
import { citingSpecWriteAction, leanWriteAction } from './test-support-fixtures.ts';
import { createMockExecCli } from './test-support-cli.ts';

const READY = 'READY_FOR_GIT_APPROVAL';
const PROFILE = '.agents/sdlc-host.json';
const VERIFY = ['node', 'tools/parity-verify.mjs'];
const CHECK = ['pnpm', '--filter', 'src', 'run', 'test'];
const PRODUCER = 'tools/parity/producer';
const CONSUMER = 'tools/parity/consumer';

const OWN = `import fs from 'node:fs';
const files = ['${PRODUCER}/src/index.ts', 'src/new/value.ts', 'services/billing/src/feature.ts'].filter(file => fs.existsSync(file));
if (files.length === 0) process.exit(3);
for (const file of files) {
	if (!fs.readFileSync(file, 'utf8').includes('export const ')) process.exit(3);
}
process.stdout.write('own=pass\\n');
`;
const READ = `import fs from 'node:fs';
const dist = fs.readFileSync('${PRODUCER}/dist/index.js', 'utf8');
if (!dist.includes('export const value = 1')) {
	process.stdout.write('consumer=fail\\n');
	process.exit(1);
}
process.stdout.write('consumer=pass\\n');
`;
const VERIFY_SOURCE = `import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
const root = process.cwd();
const run = file => {
	try {
		process.stdout.write(execFileSync(process.execPath, [file], { cwd: root, timeout: 5000, encoding: 'utf8' }));
	} catch (error) {
		process.stdout.write(String(error.stdout ?? ''));
		process.exit(error.status || 1);
	}
};
run('${PRODUCER}/own.mjs');
const overlay = ['src/new/value.ts', 'services/billing/src/feature.ts'].find(file => fs.existsSync(file));
const published = overlay && fs.existsSync('${CONSUMER}/break') ? fs.readFileSync(overlay, 'utf8') : 'export const value = 1;\\n';
fs.mkdirSync('${PRODUCER}/dist', { recursive: true });
fs.writeFileSync('${PRODUCER}/dist/index.js', published);
run('${CONSUMER}/read.mjs');
`;

function writeFile(rootDir, relative, contents) {
	const file = path.join(rootDir, relative);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, contents);
}

function plant(rootDir, { broken, verify }) {
	const ignore = path.join(rootDir, '.gitignore');
	fs.appendFileSync(ignore, fs.existsSync(ignore) ? '\n**/dist/\n' : '**/dist/\n');
	writeFile(rootDir, `${PRODUCER}/package.json`, '{"name":"producer","private":true,"type":"module"}\n');
	writeFile(rootDir, `${PRODUCER}/src/index.ts`, 'export const value = 1;\n');
	writeFile(rootDir, `${PRODUCER}/own.mjs`, OWN);
	writeFile(rootDir, `${CONSUMER}/package.json`, '{"name":"consumer","private":true,"type":"module"}\n');
	writeFile(rootDir, `${CONSUMER}/read.mjs`, READ);
	writeFile(rootDir, 'tools/parity-verify.mjs', VERIFY_SOURCE);
	if (broken) writeFile(rootDir, `${CONSUMER}/break`, '1\n');
	if (!verify) return;
	const profilePath = path.join(rootDir, PROFILE);
	const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	profile.verify = { argv: verify, coverage: { mode: 'all' } };
	profile.hydration = { installArgv: ['node', '-e', 'process.exit(0)'] };
	fs.writeFileSync(profilePath, JSON.stringify(profile));
}

function boundedHostCommand() {
	const inner = createLauncherHostCommand('CODEX_FIXTURE_KEY');
	const calls = [];
	return {
		calls,
		assertPassEnv(names) { inner.assertPassEnv(names); },
		async run(input) {
			assert.equal(input.argv[0], 'node');
			assert.equal(Number.isFinite(input.timeoutMs) && input.timeoutMs > 0, true);
			const result = await inner.run(input);
			calls.push({ argv: input.argv, timeoutMs: input.timeoutMs, stdout: result.stdout });
			return result;
		},
	};
}

function apiScript() {
	return [
		billingProposal(),
		leanWriteAction('services/billing/src/feature.ts', 'export const feature = true;\n'),
		citingSpecWriteAction(),
		{ action: { kind: 'complete', summary: 'Done' } },
		{ action: { kind: 'complete', summary: 'Audit confirmed' } },
		{ status: 'PASS', summary: 'Implementation looks solid', findings: [] },
	];
}

async function apiRoute(broken) {
	let baseSha;
	const seen = [];
	let text = '';
	const fixture = makeRealGraphFixture(`parity-api-${broken ? 'break' : 'ok'}`, apiScript(), {
		execCli(cmd, args = [], opts = {}) {
			seen.push([cmd, ...args]);
			if (cmd === 'pnpm' && args.includes('agent:verify')) {
				try {
					text += execFileSync(process.execPath, ['tools/parity-verify.mjs'], {
						cwd: opts.cwd, encoding: 'utf8', timeout: 8000, env: opts.env,
					});
				} catch (error) {
					text += String(error.stdout ?? '');
					throw error;
				}
			}
			return createMockExecCli({ baseCommitSha: baseSha, gitCli: execFileSync, requireAcceptanceCitation: false })(cmd, args, opts);
		},
	});
	try {
		assert.equal(fixture.governor.synthetic, true);
		plant(fixture.rootDir, { broken });
		execFileSync('git', ['add', '-A'], { cwd: fixture.rootDir });
		execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'parity packages'], { cwd: fixture.rootDir });
		baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.rootDir, encoding: 'utf8' }).trim();
		const approved = await reachSpecApproved(fixture);
		const envelope = createDefaultAuthorizationEnvelope({
			rootDir: fixture.rootDir, runId: fixture.runId, approvedSpecHash: approved.approvedSpecHash,
			baseCommitSha: baseSha, allowedPackages: ['services/billing'], allowedPathPrefixes: ['services/billing'],
			createBranch: true, createLocalCommits: false,
		});
		const terminal = await fixture.runtime.authorize(approved, envelope);
		assert.equal(seen.some(argv => argv.some(part => /https?:|codex|openai/i.test(String(part)))), false);
		return { state: terminal.state, text };
	} finally {
		fixture.close();
	}
}

async function codexRoute(t, { broken, hostPreflight, verify }) {
	const command = boundedHostCommand();
	const sandboxRuns = [];
	const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create, true), false, rootDir => {
		plant(rootDir, { broken, verify });
	});
	bindQualityFixture(input);
	if (hostPreflight) input.capability = { ...input.capability, hostPreflight: { timeoutMs: 60_000, passEnv: [] } };
	let outcome;
	await exercisePinnedCodexGraph(t, input, store, newPath, {
		probe: { after(args) { outcome = args.outcome; } },
		qa: 'pass', acceptance: 'passed',
		host: {
			...(hostPreflight ? { command } : {}),
			runner: async args => {
				assert.equal(Number.isFinite(args?.timeoutMs) && args.timeoutMs > 0 && args.timeoutMs <= 30_000, true);
				sandboxRuns.push(args.argv);
				if (hostPreflight) throw new Error('sandbox');
				return { exitCode: 0, output: '' };
			},
		},
	});
	assert.equal(fs.existsSync(path.join(input.rootDir, `${PRODUCER}/package.json`)), true);
	assert.equal(fs.existsSync(path.join(input.rootDir, `${CONSUMER}/package.json`)), true);
	return { outcome, command, sandboxRuns };
}

test('the seeded regression stops both routes before git approval', async t => {
	const codex = await codexRoute(t, { broken: true, hostPreflight: true, verify: VERIFY });
	assert.equal(codex.outcome.state, 'FAILED', JSON.stringify(codex.outcome.lastError ?? codex.outcome.message));
	assert.equal(codex.outcome.lastError.metadata.reason, 'PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED');
	assert.equal(codex.outcome.state === READY, false);
	const candidate = codex.command.calls.find(call => call.stdout.includes('consumer=fail'));
	assert.equal(candidate.stdout.includes('own=pass'), true);
	assert.equal(codex.sandboxRuns.length, 0);
	const api = await apiRoute(true);
	assert.equal(api.state === READY, false);
	assert.match(api.text, /own=pass/);
	assert.match(api.text, /consumer=fail/);
});

test('the same fixture without the break reaches readiness on both routes', async t => {
	const codex = await codexRoute(t, { broken: false, hostPreflight: true, verify: VERIFY });
	assert.equal(codex.outcome.state, READY, JSON.stringify(codex.outcome.lastError ?? codex.outcome.message));
	assert.equal(codex.sandboxRuns.length, 0);
	assert.equal(codex.command.calls.some(call => call.stdout.includes('consumer=pass') && call.stdout.includes('own=pass')), true);
	const api = await apiRoute(false);
	assert.equal(api.state, READY, api.text);
	assert.match(api.text, /own=pass/);
	assert.match(api.text, /consumer=pass/);
});

test('a route without hostPreflight keeps the sandboxed preflight and its two runs', async t => {
	const codex = await codexRoute(t, { broken: true, hostPreflight: false, verify: CHECK });
	assert.equal(codex.command.calls.length, 0);
	assert.equal(codex.sandboxRuns.length, 2);
	assert.equal(codex.sandboxRuns.every(argv => argv.join(' ') === CHECK.join(' ')), true);
	assert.equal(codex.outcome?.lastError?.metadata?.reason === 'PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED', false);
});
