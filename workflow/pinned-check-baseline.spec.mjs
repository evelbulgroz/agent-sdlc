import assert from 'node:assert/strict';
import test from 'node:test';
import { computeContinuation } from '../cli/continuation.ts';
import { projectTasks } from '../cli/status-document.ts';
import { SdlcError } from '../policy/errors.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { create, newPath, setup } from '../testing/pinned-codex-setup-fixture.mjs';
import { configurePinnedEvidencePlan, exercisePinnedCodexGraph } from '../testing/pinned-codex-workflow-fixture.mjs';
import { bindQualityFixture } from '../testing/pinned-preflight-fixture.mjs';

const passing = { exitCode: 0, output: '' };

// The probe forces the verification result per snapshot kind and inspects the run after the first graph pass.
async function exercise(t, { base, candidate, check, interrupted, maxOutputBytes }) {
	const { input, store } = setup(t);
	if (maxOutputBytes) {
		for (const checks of [input.approval.implementationDataScope.checks, input.capability.dataScope.checks]) checks[0].maxOutputBytes = maxOutputBytes;
		input.configuredChecks.get('unit').maxOutputBytes = maxOutputBytes;
	}
	const calls = [];
	const probe = {
		run(kind) {
			calls.push(kind);
			const result = kind === 'base' ? base : candidate;
			return typeof result === 'function' ? result() : result;
		},
		after: args => check({ ...args, t, calls, rootDir: input.rootDir, counts: args.counts() }),
	};
	await exercisePinnedCodexGraph(t, input, store, newPath, { probe, interrupted });
}

function assertFailed({ outcome, store, frozen }) {
	assert.equal(outcome.state, 'FAILED', outcome.message ?? JSON.stringify(outcome));
	const run = store.getRun(frozen.runId);
	assert.equal(run.state, 'FAILED');
	assert.equal(run.lastError.code, 'TASK_EXECUTION_FAILED');
	assert.deepEqual(computeContinuation(run), { action: 'stop', reason: 'HALTED' });
	const [task] = projectTasks(store.getTaskPlan(frozen.runId), run);
	assert.equal(run.lastError.metadata.taskId, task.id);
	assert.equal(task.failureMetadata.reason, run.lastError.metadata.reason);
	assert.equal(task.failureMetadata.outputTail, run.lastError.metadata.outputTail);
	return run.lastError;
}

test('@ac AC-02 @case AC-02.1 a non-zero base check stores FAILED and never opens a segment', async t => {
	await exercise(t, {
		base: { exitCode: 1, output: 'sh: 1: bash: not found' },
		check(args) {
			const { metadata } = assertFailed(args);
			assert.equal(metadata.reason, 'PINNED_CHECK_BASELINE_FAILED');
			assert.equal(metadata.exitCode, 1);
			assert.match(metadata.outputTail, /bash: not found/);
			assert.deepEqual(args.calls, ['base']);
			assert.equal(args.counts.launched, 0);
			assert.equal(readTaskSegmentLease(args.rootDir, args.frozen.runId), null);
		},
	});
});

test('@ac AC-02 @case AC-02.1 an empty base output stores an empty tail', async t => {
	await exercise(t, {
		base: { exitCode: 1, output: '' },
		check(args) {
			const { metadata } = assertFailed(args);
			assert.equal(metadata.outputTail, '');
			assert.equal(metadata.exitCode, 1);
		},
	});
});

test('@ac AC-02 @case AC-02.2 a passing base check admits one segment and still verifies the candidate', async t => {
	await exercise(t, {
		base: passing, candidate: passing,
		check({ outcome, counts, calls }) {
			assert.equal(outcome.state, 'EXECUTING_IMPLEMENTATION', outcome.message);
			assert.deepEqual(calls, ['base', 'candidate']);
			assert.equal(counts.launched, 1);
		},
	});
});

test('@ac AC-02 @case AC-02.3 an existing segment lease skips the base check and the segment', async t => {
	await exercise(t, {
		base: passing, interrupted: true,
		async check({ t, outcome, store, frozen, runtime, db, rootDir, calls, counts }) {
			assert.match(String(outcome.message), /injected loss before governor closure/);
			assert.deepEqual([calls, counts.launched], [['base'], 1]);
			assert.equal(readTaskSegmentLease(rootDir, frozen.runId).status, 'open');
			const reopened = new RuntimeStore(db);
			t.after(() => reopened.close());
			await assert.rejects(runtime(reopened).startExternalTransition(store.getRun(frozen.runId)), { code: 'OPERATION_NOT_PERMITTED' });
			assert.deepEqual([calls, counts.launched], [['base'], 1]);
		},
	});
});

test('@ac AC-02 @case AC-02.4 a long base output keeps only its trailing 2048 bytes', async t => {
	await exercise(t, {
		base: { exitCode: 1, output: `${'x'.repeat(3000)}bash: not found` }, maxOutputBytes: 4096,
		check(args) {
			const { metadata } = assertFailed(args);
			assert.equal(Buffer.byteLength(metadata.outputTail), 2048);
			assert.match(metadata.outputTail, /bash: not found$/);
		},
	});
});

test('@ac AC-02 a throwing or malformed base runner stores PINNED_CHECK_UNUSABLE without a segment', async t => {
	for (const base of [() => { throw new Error('runner lost'); }, { exitCode: 'bad', output: '' }]) {
		await exercise(t, {
			base,
			check(args) {
				const { metadata } = assertFailed(args);
				assert.equal(metadata.reason, 'PINNED_CHECK_UNUSABLE');
				assert.equal('exitCode' in metadata, false);
				assert.equal(args.counts.launched, 0);
			},
		});
	}
});

test('@ac AC-03 @case AC-03.1 a non-zero candidate check stores FAILED with the sandbox tail', async t => {
	await exercise(t, {
		base: passing, candidate: { exitCode: 1, output: 'ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL' },
		check(args) {
			const { message, metadata } = assertFailed(args);
			assert.equal(message, 'Independent task verification command failed');
			assert.equal(metadata.reason, 'PINNED_CHECK_CANDIDATE_FAILED');
			assert.equal(metadata.exitCode, 1);
			assert.match(metadata.outputTail, /ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL/);
			assert.equal(args.counts.launched, 1);
		},
	});
});

test('@ac AC-03 @case AC-03.1 an empty candidate output stores an empty tail', async t => {
	await exercise(t, {
		base: passing, candidate: { exitCode: 1, output: '' },
		check(args) {
			assert.equal(assertFailed(args).metadata.outputTail, '');
		},
	});
});

test('@ac AC-03 @case AC-03.2 a candidate run without a usable exit code stores PINNED_CHECK_UNUSABLE', async t => {
	await exercise(t, {
		base: passing, candidate: () => { throw new Error('aborted'); },
		check(args) {
			const { message, metadata } = assertFailed(args);
			assert.equal(message, 'Independent task verification did not finish with usable evidence');
			assert.equal(metadata.reason, 'PINNED_CHECK_UNUSABLE');
			assert.equal('exitCode' in metadata, false);
		},
	});
});

test('@ac AC-03 @case AC-03.3 a report source mismatch still rejects and stays executing', async t => {
	const { input, store } = setup(t, plan => configurePinnedEvidencePlan(plan, newPath, create, false));
	bindQualityFixture(input);
	await exercisePinnedCodexGraph(t, input, store, newPath, { acceptance: 'wrong-source' });
});

test('@ac AC-02 @case AC-02.1 preparation and stale-layer failures are stored as their own reasons without a segment', async t => {
	const failure = (reason, extra) => () => {
		throw new SdlcError('TASK_EXECUTION_FAILED', 'Pinned prerequisite mounts are unavailable', { reason, ...extra });
	};
	for (const [side, reason, extra] of [
		['base', 'PINNED_PREPARATION_FAILED', { preparationReason: 'dependency-view-unavailable' }],
		['candidate', 'PINNED_LAYER_STALE', { staleReason: 'lockfile-changed' }],
	]) {
		await exercise(t, {
			base: side === 'base' ? failure(reason, extra) : passing, candidate: side === 'candidate' ? failure(reason, extra) : passing,
			check(args) {
				const { metadata } = assertFailed(args);
				assert.equal(metadata.reason, reason);
				for (const [key, value] of Object.entries(extra)) assert.equal(metadata[key], value);
				assert.equal(args.counts.launched, side === 'base' ? 0 : 1);
			},
		});
	}
});
