import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptedSliceSetup, failingExec, JSCPD_STDOUT, persistSnapshot } from '../testing/accepted-slice-preflight-fixture.mjs';
import { makeFixture } from '../testing/test-support.mjs';
import { rescanClonePairPaths, selectClonePairPaths } from './clone-pair-paths.ts';
import { executePreflightForSnapshot } from './preflight-gate.ts';

const BILLING = 'services/billing';
const CALLERS = [BILLING, `${BILLING}/src/create.ts`, `${BILLING}/src/other.ts`];
const CUT_STDOUT = `[jscpd] clone ${BILLING}/src/create.ts:21 ~ ${BILLING}/src/crea\n`;

function dup(first, second) {
	return { firstFile: { name: first }, secondFile: { name: second } };
}

// `rescan` receives the output dir and the worktree; it may write a report, throw, or do nothing.
async function run(name, { callers = CALLERS, stdout = JSCPD_STDOUT, rescan = () => {} } = {}) {
	const fixture = makeFixture(name, []);
	const spawns = [];
	try {
		// Files exist before setup so the committed fixture tree already contains them.
		const worktree = path.join(fixture.runtimeDir, 'worktree');
		fs.mkdirSync(path.join(worktree, BILLING, 'src'), { recursive: true });
		for (const file of ['create', 'other', 'summary', 'get', 'put']) {
			fs.writeFileSync(path.join(worktree, BILLING, 'src', `${file}.ts`), '');
		}
		const bound = acceptedSliceSetup(fixture, persistSnapshot, { allowedPathPrefixes: callers, ownerPlan: true });
		const inner = failingExec(stdout);
		fixture.runtime.execCli = (cmd, args, opts) => {
			if (cmd !== 'pnpm' || args[1] !== 'jscpd') return inner(cmd, args, opts);
			spawns.push({ cmd, args, opts });
			rescan(args[args.indexOf('--output') + 1], opts.cwd);
			return '';
		};
		const { snapshot } = await executePreflightForSnapshot(fixture.runtime, bound);
		assert.equal(snapshot.blockedReason, 'QUALITY_REVIEW_BLOCKED');
		const request = fixture.artifacts.readJson(snapshot.lastError.metadata.requestArtifact);
		const stored = fixture.store.quality.getInterruptBinding(fixture.runId, request.interruptId);
		return { targetPaths: request.findings[0].finding.targetPaths, stored, spawns };
	} finally {
		fixture.close();
	}
}

const writeReport = (duplicates) => (dir) => fs.writeFileSync(path.join(dir, 'jscpd-report.json'), JSON.stringify({ duplicates }));
const exit = (status) => () => {
	throw Object.assign(new Error(`exit ${status}`), { status });
};

test('@ac AC-01 @case AC-01.1 a rescan pair replaces the finding paths and binds both authors', async () => {
	const out = await run('clone-pair-replaces', { rescan: writeReport([dup(`${BILLING}/src/create.ts`, `${BILLING}/src/summary.ts`)]) });
	assert.deepEqual(out.targetPaths, [`${BILLING}/src/create.ts`, `${BILLING}/src/summary.ts`]);
	assert.deepEqual(out.stored.affectedTaskIds, ['early-task', 'late-task']);
});

test('@ac AC-01 @case AC-01.2 a task that authors neither clone file is not bound', async () => {
	const out = await run('clone-pair-bystander', { rescan: writeReport([dup(`${BILLING}/src/create.ts`, `${BILLING}/src/summary.ts`)]) });
	assert.ok(!out.stored.affectedTaskIds.includes('bystander-task'));
});

test('@ac AC-02 @case AC-02.1 a report without a caller-file clone leaves the caller list', async () => {
	const out = await run('clone-pair-no-match', { rescan: writeReport([dup(`${BILLING}/src/get.ts`, `${BILLING}/src/put.ts`)]) });
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-02 @case AC-02.2 a thrown jscpd command leaves the caller list', async () => {
	const out = await run('clone-pair-throws', { rescan: () => { throw new Error('spawn failed'); } });
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-02 @case AC-02.3 a cut clone line with no report leaves the caller list', async () => {
	const out = await run('clone-pair-cut-line', { stdout: CUT_STDOUT });
	assert.deepEqual(out.targetPaths, CALLERS);
	assert.equal(out.spawns.length, 1);
});

test('@ac AC-02 @case AC-02.4 a report that is not valid JSON leaves the caller list', async () => {
	const out = await run('clone-pair-bad-json', { rescan: (dir) => fs.writeFileSync(path.join(dir, 'jscpd-report.json'), '{not json') });
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-02 @case AC-02.5 an exit code other than 0 or 1 leaves the caller list even with a report', async () => {
	const out = await run('clone-pair-exit-2', {
		rescan: (dir) => {
			writeReport([dup(`${BILLING}/src/create.ts`, `${BILLING}/src/summary.ts`)])(dir);
			exit(2)();
		},
	});
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-02 @case AC-02.6 a clone under a caller directory only selects nothing', async () => {
	const out = await run('clone-pair-directory-only', { rescan: writeReport([dup(`${BILLING}/src/get.ts`, `${BILLING}/src/put.ts`)]) });
	assert.deepEqual(out.targetPaths, CALLERS);
	assert.equal(selectClonePairPaths([BILLING], [dup(`${BILLING}/src/get.ts`, `${BILLING}/src/put.ts`)]), null);
});

test('@ac AC-03 @case AC-03.1 output without [jscpd] never spawns jscpd', async () => {
	const out = await run('clone-pair-not-jscpd', { stdout: 'eslint: 3 problems\n' });
	assert.equal(out.spawns.length, 0);
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-03 @case AC-03.2 an absolute in-worktree report path is normalized and selected', async () => {
	const out = await run('clone-pair-absolute', {
		rescan: (dir, worktree) => writeReport([dup(path.join(worktree, BILLING, 'src/create.ts'), path.join(worktree, BILLING, 'src/summary.ts'))])(dir),
	});
	assert.deepEqual(out.targetPaths, [`${BILLING}/src/create.ts`, `${BILLING}/src/summary.ts`]);
});

test('@ac AC-03 @case AC-03.3 a report path outside the worktree is skipped', async () => {
	const out = await run('clone-pair-outside', { rescan: writeReport([dup(`${BILLING}/src/create.ts`, '../../outside.ts')]) });
	assert.deepEqual(out.targetPaths, CALLERS);
});

test('@ac AC-03 @case AC-03.4 unsafe caller paths are not passed and paths follow --', () => {
	const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'clone-pair-unit-'));
	try {
		fs.mkdirSync(path.join(worktree, BILLING, 'src'), { recursive: true });
		fs.writeFileSync(path.join(worktree, BILLING, 'src', 'create.ts'), '');
		const spawns = [];
		const execCli = (cmd, args) => {
			spawns.push(args);
			return '';
		};
		rescanClonePairPaths(execCli, worktree, [...CALLERS, '../escape', '/etc', '-rf', 'top.ts']);
		const args = spawns[0];
		assert.deepEqual(args.slice(args.indexOf('--') + 1), [BILLING, `${BILLING}/src`]);
	} finally {
		fs.rmSync(worktree, { recursive: true, force: true });
	}
});
