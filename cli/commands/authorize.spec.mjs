import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.ts';
import { makeRealGraphFixture } from '../../testing/real-graph-fixture.ts';
import { citingSpecWriteAction, completeProposal, grammaticalAcceptance } from '../../testing/test-support.mjs';
import { slug, writeResponse as writeGlobalResponse } from '../../testing/cli-test-support.ts';

test('CLI authorize command, status projection of worktree, and READY_FOR_GIT_APPROVAL presentation', async () => {
	const testSlug = slug('authorize-lifecycle');
	const fixture = makeRealGraphFixture('authorize-lifecycle', [
		completeProposal({ touchedSurfaces: ['tools'] }),
		citingSpecWriteAction('tools/example.spec.mjs'),
		{
			action: {
				kind: 'complete',
				summary: 'Implemented slice 2',
			},
		},
		{ action: { kind: 'complete', summary: 'Audit confirmed' } },
		// reviewer role findings:
		{ schemaVersion: '1.0.0', status: 'PASS', findings: [] },
	]);
	const { rootDir: REPOSITORY_ROOT, baseCommitSha, governor, gitCli, execCli } = fixture;
	const writeResponse = (id, name, value) => writeGlobalResponse(id, name, value, REPOSITORY_ROOT);

	let runId;
	try {
		// 1. Start run
		const started = await runCli(
			['start', '--slug', testSlug, '--goal', 'Build authorized SDLC slice 2'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(started.exitCode, 2);
		runId = started.result.runId;

		// 2. Authorize before approval fails with exit code 64 (INVALID_TRANSITION)
		const prematureAuth = await runCli(
			['authorize', '--run', runId, '--interactive'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(prematureAuth.exitCode, 64);
		assert.equal(prematureAuth.result.error.code, 'INVALID_TRANSITION');

		// 3. Answer questions to reach approval
		const pending = started.result.pendingInterrupt;
		const answer = {
			schemaVersion: '1.0.0',
			interruptId: pending.interruptId,
			stateHash: pending.request.stateHash,
			answers: [
				{ questionId: 'acceptance', value: grammaticalAcceptance('Approved spec exists') },
				{ questionId: 'failure', value: 'Stale responses fail' },
				{ questionId: 'verification', value: 'Targeted tests pass' },
			],
		};
		const answerFile = writeResponse(runId, 'auth-test-answer', answer);
		const answered = await runCli(
			['answer', '--run', runId, '--interrupt', pending.interruptId, '--response-file', answerFile],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(answered.exitCode, 2);
		assert.equal(answered.result.state, 'WAITING_FOR_APPROVAL');

		// 4. Approve draft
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
		const approvalFile = writeResponse(runId, 'auth-test-approval', approval);
		const approved = await runCli(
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
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(approved.exitCode, 2);
		assert.equal(approved.result.state, 'SPEC_APPROVED');

		// 5. Authorize run (interactive flag is optional; defaults halt at READY_FOR_GIT_APPROVAL)
		const authorized = await runCli(
			['authorize', '--run', runId, '--interactive', '--json'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(authorized.exitCode, 0);
		assert.equal(authorized.result.state, 'READY_FOR_GIT_APPROVAL');
		assert.equal(authorized.result.baseCommitSha, baseCommitSha);
		const worktree = path.join(REPOSITORY_ROOT, 'tools/.agent-sdlc', runId, 'worktree');
		const env = { ...process.env, GIT_INDEX_FILE: path.join(fixture.runtimeDir, 'verify-index') };
		const git = (args) => execFileSync('git', args, { cwd: worktree, env, encoding: 'utf8' }).trim();
		git(['read-tree', baseCommitSha]);
		git(['add', '-A']);
		assert.equal(authorized.result.targetTreeSha, git(['write-tree']));
		assert.equal(authorized.result.activeGeneration, 0);
		assert.equal(authorized.result.semanticRepairsCount, 0);

		// 6. Check human status output for READY_FOR_GIT_APPROVAL
		const statusHuman = await runCli(['status', '--run', runId], {
			rootDir: REPOSITORY_ROOT,
			governor,
			gitCli,
			execCli,
		});
		assert.equal(statusHuman.exitCode, 0);
		assert.match(statusHuman.human, /READY_FOR_GIT_APPROVAL/);
		assert.match(statusHuman.human, /Outcome:\s+Preflight PASSED/);
		assert.match(statusHuman.human, /Action Required: Local Git operations are not authorized/);
		assert.match(statusHuman.human, /git diff origin\/main/);

		// 7. Authorizing again on terminal READY_FOR_GIT_APPROVAL fails with exit code 64
		const reAuth = await runCli(
			['authorize', '--run', runId, '--interactive'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(reAuth.exitCode, 64);
		assert.equal(reAuth.result.error.code, 'INVALID_TRANSITION');
	} finally {
		fixture.close();
	}
});

test('CLI authorize with local commit flags reaches DONE', async () => {
	const testSlug = slug('authorize-done');
	const fixture = makeRealGraphFixture('authorize-done', [
		completeProposal({ touchedSurfaces: ['tools'] }),
		citingSpecWriteAction('tools/example.spec.mjs'),
		{ action: { kind: 'complete', summary: 'Implemented slice 3' } },
		{ action: { kind: 'complete', summary: 'Audit confirmed' } },
		{ schemaVersion: '1.0.0', status: 'PASS', findings: [] },
	]);
	const { rootDir: REPOSITORY_ROOT, governor, gitCli, execCli } = fixture;
	const writeResponse = (id, name, value) => writeGlobalResponse(id, name, value, REPOSITORY_ROOT);

	let runId;
	try {
		const started = await runCli(
			['start', '--slug', testSlug, '--goal', 'Build authorized SDLC slice 3 commits'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(started.exitCode, 2);
		runId = started.result.runId;

		const pending = started.result.pendingInterrupt;
		const answer = {
			schemaVersion: '1.0.0',
			interruptId: pending.interruptId,
			stateHash: pending.request.stateHash,
			answers: [
				{ questionId: 'acceptance', value: grammaticalAcceptance('Approved spec exists') },
				{ questionId: 'failure', value: 'Stale responses fail' },
				{ questionId: 'verification', value: 'Targeted tests pass' },
			],
		};
		const answerFile = writeResponse(runId, 'done-answer', answer);
		const answered = await runCli(
			['answer', '--run', runId, '--interrupt', pending.interruptId, '--response-file', answerFile],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(answered.result.state, 'WAITING_FOR_APPROVAL');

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
		const approvalFile = writeResponse(runId, 'done-approval', approval);
		const approved = await runCli(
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
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(approved.result.state, 'SPEC_APPROVED');

		const authorized = await runCli(
			[
				'authorize',
				'--run',
				runId,
				'--create-branch',
				'--create-local-commits',
				'--json',
			],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli },
		);
		assert.equal(
			authorized.exitCode,
			0,
			authorized.result.error
				? `${authorized.result.error.code}: ${authorized.result.error.message}`
				: JSON.stringify(authorized.result),
		);
		assert.equal(authorized.result.state, 'DONE');
		const worktree = path.join(REPOSITORY_ROOT, 'tools/.agent-sdlc', runId, 'worktree');
		assert.equal(authorized.result.commitSha, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim());

		const statusHuman = await runCli(['status', '--run', runId], {
			rootDir: REPOSITORY_ROOT,
			governor,
			gitCli,
			execCli,
		});
		assert.equal(statusHuman.exitCode, 0);
		assert.match(statusHuman.human, /DONE/);
		assert.match(statusHuman.human, /committed tree/);
	} finally {
		fixture.close();
	}
});

test('CLI authorize with --push and --open-pr reaches DONE, pushes branch, and opens draft PR', async () => {
	const testSlug = slug('authorize-pr');
	const pushedRefs = [];
	const fixture = makeRealGraphFixture('authorize-pr', [
		completeProposal({ touchedSurfaces: ['tools'] }),
		citingSpecWriteAction('tools/example.spec.mjs'),
		{ action: { kind: 'complete', summary: 'Implemented slice 5A feature' } },
		{ action: { kind: 'complete', summary: 'Audit confirmed' } },
		{ schemaVersion: '1.0.0', status: 'PASS', findings: [] },
	]);
	const { rootDir: REPOSITORY_ROOT, governor, execCli, gitCli: baseGitCli } = fixture;
	const writeResponse = (id, name, value) => writeGlobalResponse(id, name, value, REPOSITORY_ROOT);
	const gitCli = (cmd, args = [], opts = {}) => {
		if (cmd === 'git' && args[0] === 'push') {
			const remote = args.includes('-u') ? args[2] : args[1];
			const branch = args.includes('-u') ? args[3] : args[2];
			pushedRefs.push({ remote, branch });
			return '';
		}
		return baseGitCli(cmd, args, opts);
	};
	const ghCliCalls = [];
	const ghCli = (cmd, args = [], opts = {}) => {
		ghCliCalls.push({ cmd, args, opts });
		if (cmd === 'gh' && args.includes('pr') && args.includes('create')) {
			return 'https://github.com/evelbulgroz/agent-sdlc/pull/99\n';
		}
		throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
	};

	let runId;
	try {
		const started = await runCli(
			['start', '--slug', testSlug, '--goal', 'Build authorized SDLC with PR'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli, ghCli },
		);
		runId = started.result.runId;

		const pending = started.result.pendingInterrupt;
		const answer = {
			schemaVersion: '1.0.0',
			interruptId: pending.interruptId,
			stateHash: pending.request.stateHash,
			answers: [
				{ questionId: 'acceptance', value: grammaticalAcceptance('Approved spec exists') },
				{ questionId: 'failure', value: 'Stale responses fail' },
				{ questionId: 'verification', value: 'Targeted tests pass' },
			],
		};
		const answered = await runCli(
			['answer', '--run', runId, '--interrupt', pending.interruptId, '--response-file', writeResponse(runId, 'ans-pr', answer)],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli, ghCli },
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
		const approved = await runCli(
			['answer', '--run', runId, '--interrupt', approvalPending.interruptId, '--response-file', writeResponse(runId, 'appr-pr', approval), '--json'],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli, ghCli },
		);
		assert.equal(approved.result.state, 'SPEC_APPROVED');

		const authorized = await runCli(
			[
				'authorize',
				'--run',
				runId,
				'--create-branch',
				'--create-local-commits',
				'--push',
				'--open-pr',
				'--json',
			],
			{ rootDir: REPOSITORY_ROOT, governor, gitCli, execCli, ghCli },
		);
		assert.equal(authorized.exitCode, 0, JSON.stringify(authorized.result));
		assert.equal(authorized.result.state, 'DONE');
		const worktree = path.join(REPOSITORY_ROOT, 'tools/.agent-sdlc', runId, 'worktree');
		assert.equal(authorized.result.commitSha, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim());
		assert.equal(pushedRefs.length, 1);
		assert.equal(pushedRefs[0].remote, 'origin');
		assert.equal(pushedRefs[0].branch, authorized.result.branch);
		assert.ok(authorized.result.pullRequest);
		assert.equal(authorized.result.pullRequest.url, 'https://github.com/evelbulgroz/agent-sdlc/pull/99');
		assert.equal(authorized.result.pullRequest.number, 99);
		assert.equal(authorized.result.pullRequest.draft, true);

		// Verify pr-body.md exists in artifacts
		const prBodyPath = path.join(REPOSITORY_ROOT, 'tools/.agent-sdlc', runId, 'artifacts/pr-body.md');
		assert.ok(fs.existsSync(prBodyPath));
		const prBodyContent = fs.readFileSync(prBodyPath, 'utf8');
		assert.match(prBodyContent, /## Canonical local done bar/);
		assert.match(prBodyContent, /verification: RESULT status=OK/);

		// Verify human status output formatting
		const statusHuman = await runCli(['status', '--run', runId], {
			rootDir: REPOSITORY_ROOT,
			governor,
			gitCli,
			execCli,
			ghCli,
		});
		assert.equal(statusHuman.exitCode, 0);
		assert.match(statusHuman.human, /DONE/);
		assert.match(statusHuman.human, /Pull Request:\s+https:\/\/github\.com\/evelbulgroz\/agent-sdlc\/pull\/99 \(#99\) \[draft\]/);
	} finally {
		fixture.close();
	}
});
