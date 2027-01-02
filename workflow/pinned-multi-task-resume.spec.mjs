import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { resolveRunPaths } from '../persistence/run-paths.ts';
import { sha256 } from '../policy/contracts.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { configureTwoVerticalPlan, EXTRA_CRITERIA, NEXT_PATH, NEXT_SPEC, perTaskSegment, resumeHops } from '../testing/multi-task-resume-driver.mjs';
import { newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { bindQualityFixture, pinnedPreflightFixture, useWallClock } from '../testing/pinned-preflight-fixture.mjs';

function git(rootDir, ...args) {
	return execFileSync('git', args, { cwd: rootDir, encoding: 'utf8' });
}

function readArtifacts({ db, store, runId }) {
	const run = store.getRun(runId);
	const artifacts = new ArtifactStore({ runtimeStore: store, artifactsDir: path.join(path.dirname(db), 'artifacts') });
	return { goal: artifacts.read(run.goalArtifact), draft: artifacts.readJson(run.draftArtifact), manifest: artifacts.readJson(run.taskManifestArtifact) };
}

async function drive(t, { interrupt = false, fault } = {}) {
	let spec;
	const { input, store } = setup(t, plan => { spec = configureTwoVerticalPlan(plan); });
	input.extraCriteria = EXTRA_CRITERIA;
	bindQualityFixture(input);
	const preflight = pinnedPreflightFixture(input, newPath, 'pass');
	useWallClock(input);
	let lost = !interrupt;
	const boundary = preflight.boundary;
	preflight.boundary = name => {
		boundary(name);
		if (!lost && name === 'pinned-slice-critic-returned') {
			lost = true;
			throw new Error('injected loss after slice 1 critic');
		}
	};
	const state = { registered: undefined };
	return exercisePinnedCodexGraph(t, input, store, newPath, {
		acceptance: 'passed', qa: 'pass', preflight,
		rehearsal: { governor: () => ({
			registration: {
				assessImplementationRoute: input.assess,
				registerImplementationRun(binding) {
					state.registered = binding;
					return { runId: binding.runId, digest: sha256(binding) };
				},
			},
			createSegment: ports => perTaskSegment(ports, state, spec, fault),
		}) },
		probe: { async drive(context) {
			const hops = await resumeHops({ ...context, maxHops: interrupt ? 3 : fault ? 2 : 1 });
			const { runId } = context;
			const tasks = context.store.getTaskPlan(runId).tasks;
			const second = tasks[1];
			return {
				hops, state, runId, tasks, registrations: context.counts().registrations, launched: context.counts().launched,
				run: context.store.getRun(runId), events: context.store.listEvents(runId),
				reservations: context.store.quality.getBudget(runId).reservations,
				lease: readTaskSegmentLease(input.rootDir, runId), databasePath: resolveRunPaths(runId, input.rootDir).databasePath, fixtureDatabase: context.db,
				artifacts: readArtifacts(context),
				expected: new RoleRegistry({ rootDir: input.rootDir }).load().hashes,
				blobs: second?.targetTreeSha ? [newPath, NEXT_PATH, NEXT_SPEC].map(file => git(input.rootDir, 'cat-file', '-p', `${second.targetTreeSha}:${file}`)) : [],
			};
		} },
	});
}

const runs = new Map();
const shared = (t, key, options) => {
	if (!runs.has(key)) runs.set(key, drive(t, options));
	return runs.get(key);
};
const named = (events, type, kind) => events.filter(event => event.eventType === type && event.payload.kind === kind);

test('@ac AC-01 @case AC-01.1 @case AC-01.2 @case AC-01.3 the run lives in the one database resume opens', async t => {
	const result = await shared(t, 'straight', {});
	assert.equal(result.databasePath, result.fixtureDatabase);
	assert.notEqual(result.artifacts.goal.length, 0);
	assert.equal(result.artifacts.draft.acceptanceCriteria.some(text => text.startsWith('AC-02')), true);
	assert.equal(Object.keys(result.artifacts.manifest).length > 0, true);
	assert.notEqual(result.hops[0].outcome.result?.error?.code, 'STORE_RECONCILIATION_FAILED');
	assert.equal(result.run.state, 'READY_FOR_GIT_APPROVAL');
	assert.equal(Object.keys(result.expected).length, 5);
	for (const [name, hash] of Object.entries(result.expected)) assert.equal(result.run[name], hash, name);
});

test('@ac AC-02 @case AC-02.1 @case AC-02.3 an uninterrupted run reaches ready in one resume with two segments', async t => {
	const { hops, launched, registrations } = await shared(t, 'straight', {});
	assert.equal(hops.length, 1);
	assert.equal(hops[0].state, 'READY_FOR_GIT_APPROVAL');
	assert.deepEqual(hops[0].tasks, ['completed', 'completed']);
	assert.equal(launched, 2);
	assert.equal(registrations, 1);
});

test('@ac AC-03 @case AC-03.1 @case AC-03.2 task 2 starts from task 1 target tree and keeps its edits', async t => {
	const { tasks, blobs } = await shared(t, 'straight', {});
	assert.equal(tasks[1].parentTreeSha, tasks[0].targetTreeSha);
	assert.notEqual(tasks[1].targetTreeSha, tasks[0].targetTreeSha);
	assert.deepEqual(blobs.slice(0, 2), ['export const graphCandidate = true;\n', 'export const next = true;\n']);
});

test('@ac AC-02 @case AC-02.2 @case AC-02.3 @ac AC-04 @case AC-04.1 @case AC-04.2 @case AC-04.3 an interrupted run resumes cleanly', async t => {
	const { hops, events, lease, reservations, registrations } = await shared(t, 'interrupted', { interrupt: true });
	assert.equal(hops.length, 2);
	assert.equal(hops[0].state, 'REVIEWING_QA');
	assert.deepEqual(hops[0].tasks, ['completed', 'pending']);
	assert.equal(hops[0].launched, 1);
	assert.equal(hops[1].state, 'READY_FOR_GIT_APPROVAL');
	assert.deepEqual(hops[1].tasks, ['completed', 'completed']);
	assert.equal(hops[1].launched, 2);
	assert.equal(registrations, 1);
	assert.equal(named(events, 'MODEL_OPERATION_REQUESTED', 'registered-task-segment').length, 2);
	assert.equal(named(events, 'MODEL_OPERATION_REQUESTED', 'pinned-slice-qa-dispatch').length, 2);
	assert.equal(lease?.status, 'drained');
	assert.equal(reservations.length > 0, true);
	assert.deepEqual([...new Set(reservations.map(entry => entry.status))], ['consumed']);
});

test('@ac AC-05 @case AC-05.1 a stale completion revision stops the run before preflight', async t => {
	const { hops, events } = await shared(t, 'stale-completion', { fault: 'stale-completion' });
	const last = hops.at(-1);
	assert.equal(hops[0].outcome.result?.error?.code, 'OPERATION_NOT_PERMITTED');
	assert.equal(hops[0].outcome.result?.error?.metadata?.reason, 'PINNED_SEGMENT_CANDIDATE_REVISION_STALE');
	assert.equal(last.state, 'EXECUTING_IMPLEMENTATION');
	assert.notEqual(last.tasks[1], 'completed');
	assert.equal(events.some(event => String(event.payload.kind ?? '').includes('preflight')), false);
});

test('@ac AC-05 @case AC-05.2 a stale expectedRevision edit is denied and changes nothing', async t => {
	const { state, hops, blobs } = await shared(t, 'stale-edit', { fault: 'stale-edit' });
	assert.deepEqual(state.staleEdit, { code: 'OPERATION_NOT_PERMITTED' });
	assert.equal(hops.at(-1).state, 'READY_FOR_GIT_APPROVAL');
	assert.equal(blobs[2].includes('@case AC-02.1'), true);
	assert.equal(blobs[2].includes('stale'), false);
});

test('@ac AC-05 @case AC-05.3 a second lease left open stops short of ready', async t => {
	const { hops, lease, launched } = await shared(t, 'open-lease', { fault: 'open-lease' });
	assert.notEqual(hops.at(-1).state, 'READY_FOR_GIT_APPROVAL');
	assert.equal(lease?.status, 'open');
	assert.equal(lease?.lease.taskId, 'vertical-task');
	assert.equal(launched, 2);
});
