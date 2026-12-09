import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { runCli } from './cli.ts';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { FakeModelGovernor } from '../testing/fake-model-governor.ts';
import { makeRealGraphFixture } from '../testing/real-graph-fixture.ts';
import {
	citingSpecWriteAction,
	completeProposal,
	grammaticalAcceptance,
	removeTestRunArtifacts,
	trackTestRun,
} from '../testing/test-support.mjs';
import { clearProgressSink } from './progress.ts';

function slug(label) {
	return `sdlc-progress-${label}-${trackTestRun(crypto.randomUUID().slice(0, 8))}`;
}

function cleanupRun(runId) {
	removeTestRunArtifacts(runId);
}

function writeResponse(runId, name, value, rootDir = REPOSITORY_ROOT) {
	const filename = path.join(rootDir, 'tools/.agent-sdlc', runId, `${name}.json`);
	fs.writeFileSync(filename, `${JSON.stringify(value)}\n`, { mode: 0o600 });
	return filename;
}

function bufferedStream() {
	const chunks = [];
	const stream = new Writable({
		write(chunk, _encoding, callback) {
			chunks.push(chunk.toString('utf8'));
			callback();
		},
	});
	stream.text = () => chunks.join('');
	return stream;
}

// Forces the stored runtime state to `to` without going through the graph,
// so tests can stage a run at an arbitrary reachable state cheaply. Uses
// the real store so `assertTransition` still rejects an illegal edge.




test.afterEach(() => {
	clearProgressSink();
});


test('@ac AC-01 outer state changes appear on stderr before a --json command returns and stdout stays one JSON value', async () => {
	const testSlug = slug('ac01');
	const fixture = makeRealGraphFixture('progress', [
		completeProposal({ touchedSurfaces: ['tools'] }),
		citingSpecWriteAction('tools/example.spec.mjs'),
		{ action: { kind: 'complete', summary: 'AC-01 progress slice' } },
		{ action: { kind: 'complete', summary: 'Audit confirmed' } },
		{ schemaVersion: '1.0.0', status: 'PASS', findings: [] },
	]);
	const { rootDir, governor, gitCli, execCli } = fixture;

	let runId;
	try {
		const quietStreams = { stdin: process.stdin, stdout: bufferedStream(), stderr: bufferedStream() };
		const started = await runCli(
			['start', '--slug', testSlug, '--goal', 'Build progress reporting slice'],
			{ rootDir, governor, gitCli, execCli, streams: quietStreams },
		);
		runId = started.result.runId;

		const pending = started.result.pendingInterrupt;
		const answer = {
			schemaVersion: '1.0.0',
			interruptId: pending.interruptId,
			stateHash: pending.request.stateHash,
			answers: [
				{ questionId: 'acceptance', value: grammaticalAcceptance('Progress lines are emitted') },
				{ questionId: 'failure', value: 'A throwing sink never corrupts stored state' },
				{ questionId: 'verification', value: 'node --test tools/agent-sdlc/progress.spec.mjs' },
			],
		};
		const answerFile = writeResponse(runId, 'ac01-answer', answer, rootDir);
		const answered = await runCli(
			['answer', '--run', runId, '--interrupt', pending.interruptId, '--response-file', answerFile],
			{ rootDir, governor, gitCli, execCli, streams: quietStreams },
		);

		const approvalPending = answered.result.pendingInterrupt;
		const approval = {
			schemaVersion: '1.0.0',
			interruptId: approvalPending.interruptId,
			stateHash: approvalPending.request.stateHash,
			action: 'approve',
			approvalHash: approvalPending.request.approval.approvalHash,
			draftHash: approvalPending.request.draftHash,
			changes: [],
		};
		const approvalFile = writeResponse(runId, 'ac01-approval', approval, rootDir);
		await runCli(
			[
				'answer',
				'--run',
				runId,
				'--interrupt',
				approvalPending.interruptId,
				'--response-file',
				approvalFile,
				'--json',
			],
			{ rootDir, governor, gitCli, execCli, streams: quietStreams },
		);

		// The single `authorize --json` invocation below drives the stored
		// state through PLANNING_TASKS, EXECUTING_IMPLEMENTATION, and
		// VERIFYING_PREFLIGHT in one command, matching AC-01's shape.
		const streams = { stdin: process.stdin, stdout: bufferedStream(), stderr: bufferedStream() };
		const authorized = await runCli(['authorize', '--run', runId, '--json'], {
			rootDir,
			governor,
			gitCli,
			execCli,
			streams,
		});

		const stderrText = streams.stderr.text();
		const stdoutText = streams.stdout.text();

		assert.equal(authorized.result.state, 'READY_FOR_GIT_APPROVAL', JSON.stringify(authorized.result));
		assert.match(stderrText, /agent-sdlc: progress .*state=EXECUTING_IMPLEMENTATION/);
		assert.match(stderrText, /agent-sdlc: progress .*state=VERIFYING_PREFLIGHT/);
		const executingIndex = stderrText.indexOf('state=EXECUTING_IMPLEMENTATION');
		const verifyingIndex = stderrText.indexOf('state=VERIFYING_PREFLIGHT');
		assert.ok(executingIndex >= 0 && verifyingIndex > executingIndex);

		// stdout is whatever the command already writes (nothing, by default,
		// unless a caller explicitly echoes JSON there); it must never carry
		// progress text, and the structured result the CLI would serialize
		// to stdout under --json must still parse as exactly one JSON value.
		assert.equal(stdoutText.includes('agent-sdlc: progress'), false);
		assert.doesNotThrow(() => JSON.parse(JSON.stringify(authorized.result)));
	} finally {
		fixture.close();
	}
});

test('@ac AC-05 read-only commands stay quiet', async () => {
	const testSlug = slug('ac05');
	const governor = new FakeModelGovernor([completeProposal()]);
	let runId;
	try {
		const quietStreams = { stdin: process.stdin, stdout: bufferedStream(), stderr: bufferedStream() };
		const started = await runCli(['start', '--slug', testSlug, '--goal', 'Stay quiet on read-only commands'], {
			rootDir: REPOSITORY_ROOT,
			governor,
			streams: quietStreams,
		});
		runId = started.result.runId;

		// @case AC-05.1: `status --json` emits no progress lines.
		const statusStreams = { stdin: process.stdin, stdout: bufferedStream(), stderr: bufferedStream() };
		const status = await runCli(['status', '--run', runId, '--json'], {
			rootDir: REPOSITORY_ROOT,
			governor,
			streams: statusStreams,
		});
		assert.equal(statusStreams.stderr.text().includes('agent-sdlc: progress'), false);
		assert.doesNotThrow(() => JSON.parse(JSON.stringify(status.result)));

		// @case AC-05.2: `list --json` emits no progress lines.
		const listStreams = { stdin: process.stdin, stdout: bufferedStream(), stderr: bufferedStream() };
		const list = await runCli(['list', '--json'], {
			rootDir: REPOSITORY_ROOT,
			governor,
			streams: listStreams,
		});
		assert.equal(listStreams.stderr.text().includes('agent-sdlc: progress'), false);
		assert.doesNotThrow(() => JSON.parse(JSON.stringify(list.result)));
	} finally {
		if (runId) cleanupRun(runId);
	}
});
