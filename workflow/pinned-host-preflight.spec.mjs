import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeContinuation, pinnedQaPending } from '../cli/continuation.ts';
import { runProcessGroup } from '../execution/host-command-environment.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { sha256 } from '../policy/contracts.ts';
import { create, newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { configurePinnedEvidencePlan, exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { bindQualityFixture } from '../testing/pinned-preflight-fixture.mjs';
import { resolveHydrationPlan } from './hydration-steps.ts';

const READY = 'READY_FOR_GIT_APPROVAL';
const EXEC = 'EXECUTING_IMPLEMENTATION';
const VERIFY = 'VERIFYING_PREFLIGHT';
const BASE_FAIL = 'PINNED_HOST_PREFLIGHT_BASELINE_FAILED';
const CAND_FAIL = 'PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED';
const UNUSABLE = 'PINNED_HOST_PREFLIGHT_UNUSABLE';
const UNBOUND = 'PINNED_HOST_PREFLIGHT_UNBOUND';
const PROFILE = '.agents/sdlc-host.json';
const RECEIPT = 'tools/.agent-preflight-last.json';
const ok = { exitCode: 0, stdout: '', stderr: '', timedOut: false };
const why = o => JSON.stringify(o.lastError ?? o.message);

function optIn(input, hostPreflight = { timeoutMs: 60_000, passEnv: [] }) {
	input.capability = { ...input.capability, hostPreflight };
}

function scripted(run) {
	const calls = [];
	return { calls, assertPassEnv() {}, async run(input) { calls.push(input); return run ? await run(input) : ok; } };
}

function sandbox(host) {
	host.runner = async () => { host.sandbox = (host.sandbox ?? 0) + 1; throw new Error('sandbox'); };
	return host;
}

const readProfile = rootDir => JSON.parse(fs.readFileSync(path.join(rootDir, PROFILE), 'utf8'));
const writeProfile = (rootDir, profile) => fs.writeFileSync(path.join(rootDir, PROFILE), JSON.stringify(profile));

function reportedVerify(rootDir) {
	const profile = readProfile(rootDir);
	profile.verify = {
		argv: ['npm', 'test'], resultPath: RECEIPT, require: { status: 'OK', canonical: true },
		headField: 'gitHeadSha', coverage: { mode: 'reported' },
	};
	writeProfile(rootDir, profile);
}

function frozenHost(rootDir) {
	fs.writeFileSync(path.join(rootDir, 'c.txt'), 'frozen\n');
	const profile = readProfile(rootDir);
	profile.verify = { argv: ['node', 'frozen-verify', '{baseSha}'], coverage: { mode: 'all' } };
	profile.hydration = {
		installArgv: ['echo', 'frozen-install'], steps: [['echo', 'frozen-step']],
		untrackedCopies: [{ source: 'c.txt', target: 'node_modules/c.txt', required: true }],
	};
	writeProfile(rootDir, profile);
}

function receipt(cwd, fields = {}) {
	const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
	const tree = execFileSync('git', ['write-tree'], { cwd, encoding: 'utf8' }).trim();
	const file = path.join(cwd, RECEIPT);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const body = { status: 'OK', canonical: true, gitHeadSha: head, candidateTreeSha: tree, validatedPackages: ['src'], ...fields };
	fs.writeFileSync(file, JSON.stringify(body));
}

function hashesOf(rootDir) {
	const profile = loadHostProfile(rootDir);
	const hostPreflight = profile.implementationRoutes.routes[0].hostPreflight;
	return { verifyHash: sha256(profile.verify), hydrationHash: sha256(resolveHydrationPlan(profile)), hostPreflightHash: sha256(hostPreflight) };
}

const baseEvent = (store, runId) => store.listEvents(runId).find(event => event.payload.kind === 'pinned-host-preflight-base');
const admission = (store, runId, phase) => store.listEvents(runId).find(event => event.payload.kind === 'pinned-canonical-preflight-admission' && event.payload.phase === phase);

function storedText(store, runId, db) {
	const dir = path.join(path.dirname(db), 'artifacts');
	return JSON.stringify(store.listEvents(runId)) + fs.readdirSync(dir).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
}

function treesGone(rootDir, run) {
	const runDir = path.join(liveRunRoot(rootDir), run.runId);
	assert.equal(run.worktreePath ?? run.integrationWorktreePath ?? null, null);
	assert.equal(fs.existsSync(path.join(runDir, 'worktree')) || fs.existsSync(path.join(runDir, 'worktrees', 'integration')), false);
}

function failed(outcome) {
	assert.equal(outcome.state, 'FAILED', JSON.stringify(outcome.lastError ?? outcome.message ?? outcome));
	return outcome.lastError;
}

async function runBase(t, { hostPreflight, prepareBase, host, check }) {
	const { input, store } = setup(t, () => {}, false, prepareBase);
	if (hostPreflight !== null) optIn(input, hostPreflight);
	await exercisePinnedCodexGraph(t, input, store, newPath, {
		probe: { after: args => check({ ...args, input }) }, ...(host ? { host } : {}),
	});
}

async function runCandidate(t, { hostPreflight, prepareBase, host, acceptance = 'passed', check }) {
	const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create, true), false, prepareBase);
	bindQualityFixture(input);
	optIn(input, hostPreflight);
	await exercisePinnedCodexGraph(t, input, store, newPath, {
		probe: { after: args => check({ ...args, input }) }, qa: 'pass', acceptance, host,
	});
}

test('absent hostPreflight opens one segment', async t => {
	await runBase(t, { hostPreflight: null, check({ outcome, store, frozen, counts }) {
		assert.equal(outcome.state, EXEC, outcome.message);
		assert.equal(counts().launched, 1);
		assert.equal(store.listEvents(frozen.runId).some(event => event.payload.mode === 'host'), false);
	} });
});

test('passing base records hashes and one segment', async t => {
	const command = scripted();
	await runBase(t, { host: sandbox({ command }), check({ outcome, store, frozen, input, counts }) {
		assert.equal(outcome.state, EXEC, outcome.message);
		assert.equal(counts().launched, 1);
		assert.equal(command.calls.length >= 2, true);
		assert.deepEqual(baseEvent(store, frozen.runId).payload, {
			...baseEvent(store, frozen.runId).payload, ...hashesOf(input.rootDir), status: 'OK', mode: 'host',
		});
		treesGone(input.rootDir, store.getRun(frozen.runId));
		assert.equal(command.calls[0].env.CI, 'true');
		assert.deepEqual(Object.keys(command.calls[0].env).sort(), ['CI', 'HOME', 'LANG', 'PATH', 'TMPDIR']);
	} });
});

test('failing base verify opens no segment', async t => {
	const command = scripted(input => input.argv[0] === 'npm' ? { ...ok, exitCode: 1, stdout: 'x' } : ok);
	await runBase(t, { host: sandbox({ command }), check({ outcome, store, frozen, input, counts }) {
		const error = failed(outcome);
		assert.equal(error.metadata.reason, BASE_FAIL);
		assert.equal(typeof error.metadata.failurePacketArtifact, 'string');
		assert.equal(counts().launched, 0);
		treesGone(input.rootDir, store.getRun(frozen.runId));
	} });
});

test('short route deadline opens no segment', async t => {
	const command = scripted();
	await runBase(t, { hostPreflight: { timeoutMs: 1_800_000, passEnv: [] }, host: sandbox({ command }), check({ outcome, counts }) {
		const error = failed(outcome);
		assert.equal(error.metadata.reason, UNUSABLE);
		assert.equal(error.metadata.stage, 'deadline');
		assert.equal(counts().launched, 0);
		assert.equal(command.calls.length > 0, true);
	} });
});

test('missing runner is denied before a segment', async t => {
	for (const host of [{ command: scripted() }, sandbox({})]) {
		await runBase(t, { host, check({ outcome, counts, store, frozen }) {
			assert.equal(outcome.code, 'OPERATION_NOT_PERMITTED');
			assert.equal(outcome.metadata.reason, 'PINNED_HOST_PREFLIGHT_RUNNER_REQUIRED');
			assert.equal(counts().launched, 0);
			assert.equal(admission(store, frozen.runId, 'base'), undefined);
			assert.equal(host.command?.calls.length ?? 0, 0);
		} });
	}
});

test('reported base receipt accepts authorized and empty packages', async t => {
	for (const validatedPackages of [['src'], []]) {
		const command = scripted(async input => { if (input.argv[0] === 'npm') receipt(input.cwd, { validatedPackages }); return ok; });
		await runBase(t, { prepareBase: reportedVerify, host: sandbox({ command }), check({ outcome, counts }) {
			assert.equal(outcome.state, EXEC, why(outcome));
			assert.equal(counts().launched, 1);
		} });
	}
});

test('reported base receipt rejects a missing tree or unknown package', async t => {
	for (const fields of [{ candidateTreeSha: undefined }, { validatedPackages: ['other'] }]) {
		const command = scripted(async input => { if (input.argv[0] === 'npm') receipt(input.cwd, fields); return ok; });
		await runBase(t, { prepareBase: reportedVerify, host: sandbox({ command }), check({ outcome, counts }) {
			assert.equal(failed(outcome).metadata.reason, BASE_FAIL);
			assert.equal(counts().launched, 0);
		} });
	}
});

test('unset passEnv variable is named before any command', async t => {
	delete process.env.UNSET_VAR;
	const command = scripted();
	await runBase(t, {
		hostPreflight: { timeoutMs: 60_000, passEnv: ['UNSET_VAR'] }, host: sandbox({ command }),
		check({ outcome }) {
			const error = failed(outcome);
			assert.equal(error.metadata.reason, UNUSABLE);
			assert.equal(error.metadata.stage, 'environment');
			assert.equal(error.metadata.variable, 'UNSET_VAR');
			assert.equal(error.metadata.phase, 'base');
			assert.equal(command.calls.length, 0);
		},
	});
});

test('listed values reach commands and only long ones are redacted', async t => {
	process.env.S8 = 'sekret88';
	process.env.S7 = 'short7!';
	t.after(() => { delete process.env.S8; delete process.env.S7; });
	const command = scripted(input => ({
		...ok, exitCode: input.argv[0] === 'npm' ? 1 : 0,
		stdout: `${process.env.S8} ${process.env.S7}`,
	}));
	await runBase(t, {
		hostPreflight: { timeoutMs: 60_000, passEnv: ['S7', 'S8'] },
		host: sandbox({
			command, prepare(rootDir) {
				const profile = readProfile(rootDir);
				profile.hydration = { steps: [['node', '-e', 'step']] };
				writeProfile(rootDir, profile);
			},
		}),
		check({ outcome, store, frozen, db }) {
			assert.equal(failed(outcome).metadata.reason, BASE_FAIL);
			assert.deepEqual(command.calls.map(call => call.argv[0]), ['pnpm', 'node', 'npm']);
			for (const call of command.calls) {
				assert.equal(call.env.S8, 'sekret88');
				assert.equal(call.env.S7, 'short7!');
			}
			const text = storedText(store, frozen.runId, db);
			assert.equal(text.includes('sekret88'), false);
			assert.equal(text.includes('short7!'), true);
			assert.equal(text.includes('[redacted]'), true);
		},
	});
});

test('listed HOME is the launcher home', async t => {
	const command = scripted();
	await runBase(t, {
		hostPreflight: { timeoutMs: 60_000, passEnv: ['HOME'] }, host: sandbox({ command }),
		check() {
			assert.equal(command.calls[0].env.HOME, process.env.HOME);
			assert.equal(fs.existsSync(process.env.HOME), true);
		},
	});
});

test('failed install stops before verify', async t => {
	const command = scripted(() => ({ ...ok, exitCode: 1, stderr: 'x' }));
	await runBase(t, { host: sandbox({ command }), check({ outcome }) {
		const error = failed(outcome);
		assert.equal(error.metadata.stage, 'hydration');
		assert.equal(command.calls.some(call => call.argv[0] === 'npm'), false);
	} });
});

test('changed preparation policy stops before verify', async t => {
	const command = scripted(input => {
		if (input.argv[0] === 'pnpm') {
			const profile = readProfile(input.cwd);
			profile.verificationPreparation = { builds: [{ id: 'b', targetPackages: ['src'], packagePath: 'src', argv: ['pnpm', 'run', 'build'], outputPathPrefixes: ['dist'] }] };
			writeProfile(input.cwd, profile);
		}
		return ok;
	});
	await runBase(t, { host: sandbox({ command }), check({ outcome }) {
		assert.equal(failed(outcome).metadata.stage, 'preparation');
		assert.equal(command.calls.some(call => call.argv[0] === 'npm'), false);
	} });
});

test('lost base admission is not rerun', async t => {
	const command = scripted();
	await runBase(t, {
		host: sandbox({ command, boundary(name, context) { if (name === 'pinned-host-preflight-command-returned' && context.phase === 'base') throw new Error('lost'); } }),
		check: async ({ outcome, store, frozen, runtime }) => {
			assert.equal(outcome.state, EXEC);
			assert.equal(baseEvent(store, frozen.runId), undefined);
			assert.equal(admission(store, frozen.runId, 'base').payload.phase, 'base');
			const before = command.calls.length;
			const again = await runtime(store).startExternalTransition(store.getRun(frozen.runId));
			assert.equal(again.state, EXEC);
			assert.equal(command.calls.length, before);
		},
	});
});

test('timeout kills the child process group', async t => {
	const command = { calls: [], assertPassEnv() {}, run: input => { command.calls.push(input); return runProcessGroup(input); } };
	let pidFile;
	await runBase(t, {
		hostPreflight: { timeoutMs: 1000, passEnv: [] },
		host: sandbox({
			command, prepare(rootDir) {
				pidFile = path.join(rootDir, 'child.pid');
				const profile = readProfile(rootDir);
				profile.hydration = { installArgv: ['sh', '-c', `sleep 30 & echo $! > ${pidFile}; wait`] };
				writeProfile(rootDir, profile);
			},
		}),
		check({ outcome, input, store, frozen }) {
			const error = failed(outcome);
			assert.equal(error.metadata.reason, UNUSABLE);
			assert.equal(error.metadata.stage, 'timeout');
			const pid = Number(fs.readFileSync(pidFile, 'utf8'));
			assert.throws(() => process.kill(pid, 0));
			treesGone(input.rootDir, store.getRun(frozen.runId));
		},
	});
});

test('passing candidate reaches readiness once', async t => {
	const command = scripted();
	const host = sandbox({ command, prepare(rootDir) {
		const profile = readProfile(rootDir);
		profile.verify = { argv: ['node', 'check', '{baseSha}'], coverage: profile.verify.coverage };
		writeProfile(rootDir, profile);
	} });
	await runCandidate(t, { hostPreflight: { timeoutMs: 31_000, passEnv: [] }, host, check: async ({ outcome, store, frozen, input, runtime }) => {
		assert.equal(outcome.state, READY, why(outcome));
		assert.equal(host.sandbox ?? 0, 0);
		const run = store.getRun(frozen.runId);
		const passed = store.listEvents(frozen.runId).find(event => event.payload.mode === 'host' && event.payload.kind === 'pinned-canonical-preflight');
		assert.equal(passed.payload.status, 'OK');
		assert.equal(Object.hasOwn(passed.payload, 'qualificationHash'), false);
		assert.ok(admission(store, frozen.runId, 'candidate').payload.timeoutMs > 30_000);
		assert.ok(command.calls.some(call => call.cwd.endsWith(`${path.sep}integration`) && call.argv[2] === input.approval.baseCommitSha));
		const before = command.calls.length;
		assert.equal((await runtime(store).startExternalTransition(run)).state, READY);
		assert.equal(command.calls.length, before);
	} });
});

test('rejected candidate receipt keeps its artifacts', async t => {
	const command = scripted(async input => {
		if (input.argv[0] !== 'npm') return ok;
		if (!input.cwd.includes('integration')) { receipt(input.cwd); return ok; }
		receipt(input.cwd, { status: 'FAIL', canonical: false, base: '0'.repeat(40), gitHeadSha: '1'.repeat(40), validatedPackages: [] });
		return { ...ok, exitCode: 1, stdout: 'x' };
	});
	await runCandidate(t, { prepareBase: reportedVerify, host: sandbox({ command }), check({ outcome }) {
		const error = failed(outcome);
		assert.equal(error.metadata.reason, CAND_FAIL);
		assert.equal(error.metadata.phase, 'candidate');
		assert.equal(typeof error.metadata.failurePacketArtifact, 'string');
		assert.equal(typeof error.metadata.rawOutputArtifact, 'string');
	} });
});

test('worktree profile edits keep the frozen commands', async t => {
	let saved = '';
	const command = scripted(input => {
		const candidate = input.cwd.endsWith(`${path.sep}integration`);
		if (candidate && input.argv[1] === 'frozen-install') {
			const profile = readProfile(input.cwd);
			saved = JSON.stringify(profile);
			profile.verify = { argv: ['npm', 'tampered'] };
			profile.hydration = { installArgv: ['npm', 'tampered-install'], steps: [['npm', 'tampered-step']] };
			writeProfile(input.cwd, profile);
		}
		if (candidate && saved && input.argv[1] === 'frozen-step') fs.writeFileSync(path.join(input.cwd, PROFILE), saved);
		if (input.argv[1] === 'frozen-verify') assert.equal(fs.readFileSync(path.join(input.cwd, 'node_modules/c.txt'), 'utf8'), 'frozen\n');
		return ok;
	});
	await runCandidate(t, { host: sandbox({ command, prepare: frozenHost }), check({ outcome, input }) {
		assert.equal(outcome.state, READY, why(outcome));
		assert.equal(command.calls.some(call => call.argv.includes('tampered') || call.argv.includes('tampered-install')), false);
		assert.equal(command.calls.some(call => call.argv[2] === input.approval.baseCommitSha), true);
	} });
});

test('rewritten root profile denies the candidate', async t => {
	const command = scripted(input => {
		const marker = `${path.sep}.agent-sdlc${path.sep}`;
		if (input.argv.includes('--frozen-lockfile') && input.cwd.endsWith(`${path.sep}worktree`)) {
			const rootDir = input.cwd.slice(0, input.cwd.lastIndexOf(marker));
			const profile = readProfile(rootDir);
			profile.verify = { ...profile.verify, argv: ['npm', 'rewritten'] };
			writeProfile(rootDir, profile);
		}
		return ok;
	});
	await runCandidate(t, { host: sandbox({ command }), check({ outcome }) {
		assert.equal(outcome.code, 'OPERATION_NOT_PERMITTED', why(outcome));
		assert.equal(outcome.metadata.reason, UNBOUND);
		assert.equal(command.calls.some(call => call.cwd.includes('integration') || call.argv.includes('rewritten')), false);
	} });
});

test('modified candidate source fails', async t => {
	const command = scripted(input => {
		if (input.argv[0] === 'npm' && input.cwd.includes('integration')) fs.writeFileSync(path.join(input.cwd, 'src/tampered.ts'), 'export const tampered = true;\n');
		return ok;
	});
	await runCandidate(t, { host: sandbox({ command }), check({ outcome }) {
		assert.equal(failed(outcome).metadata.reason, CAND_FAIL);
	} });
});

test('lost candidate admission reports HALTED', async t => {
	const command = scripted();
	await runCandidate(t, {
		hostPreflight: { timeoutMs: 31_000, passEnv: [] },
		host: sandbox({ command, boundary(name, context) { if (name === 'pinned-host-preflight-command-returned' && context.phase === 'candidate') throw new Error('lost'); } }),
		check: async ({ outcome, store, frozen, runtime }) => {
			assert.equal(outcome.state, VERIFY);
			assert.equal(outcome.preflightBindingArtifact ?? null, null);
			assert.equal(admission(store, frozen.runId, 'candidate').payload.timeoutMs > 30_000, true);
			assert.deepEqual(computeContinuation(outcome, { pinnedQaPending: pinnedQaPending(store, outcome) }), { action: 'stop', reason: 'HALTED' });
			const before = command.calls.length;
			const again = await runtime(store).startExternalTransition(store.getRun(frozen.runId));
			assert.equal(again.state, VERIFY);
			assert.equal(command.calls.length, before);
		},
	});
});

test('bound reopen confirms, and a changed base event denies', async t => {
	for (const tamper of [false, true]) {
		const command = scripted();
		await runCandidate(t, {
			host: sandbox({ command, boundary(name) { if (name === 'pinned-host-preflight-bound') throw new Error('bound lost'); } }),
			check: async ({ outcome, store, frozen, runtime }) => {
				assert.match(String(outcome.message), /bound lost/);
				const run = store.getRun(frozen.runId);
				assert.equal(typeof run.preflightBindingArtifact, 'string');
				const before = command.calls.length;
				if (tamper) {
					const rows = store.database.prepare('SELECT event_id, event_json FROM events WHERE run_id = ?').all(frozen.runId);
					const row = rows.find(item => item.event_json.includes('"pinned-host-preflight-base"'));
					const event = JSON.parse(row.event_json);
					event.payload.verifyHash = '0'.repeat(64);
					store.database.prepare('UPDATE events SET event_json = ? WHERE event_id = ?').run(JSON.stringify(event), row.event_id);
					await assert.rejects(runtime(store).startExternalTransition(run), error => error.metadata?.reason === UNBOUND);
				} else {
					const confirmed = await runtime(store).startExternalTransition(run);
					assert.equal(confirmed.state, READY, JSON.stringify(confirmed.lastError));
				}
				assert.equal(command.calls.length, before);
			},
		});
	}
});
