import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeWorktreeDigest } from '../execution/minimal-verification.ts';
import { startPilotFixtureBridge } from '../execution/pilot-fixture-bridge.ts';
import { verifyPilotFixtureCompletion } from '../execution/pilot-fixture-acceptance.ts';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { pilotAttemptBoundEvent, pilotContributionEvent, pilotLineageStartedEvent, pilotOperationId } from '../review/pilot-author-lineage.ts';
import { billingProposal, reachSpecApproved } from '../testing/graph-fixtures.ts';
import { makeRealGraphFixture } from '../testing/real-graph-fixture.ts';
import { resolveTaskWorktreeDir, resolveWorktreeDir } from './worktrees.ts';

const pkg = 'services/billing';
const note = `${pkg}/src/feature.mjs`;
const oracle = `${pkg}/src/feature.spec.mjs`;
const body = 'export const feature = true;\n';
const oracleBody = `
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feature } from './feature.mjs';
test('holds the approved outcome @ac AC-01', () => { assert.equal(feature, true); });
`;
const complete = { kind: 'complete', summary: 'The result is visible.' };
const testArgv = [process.execPath, '--test', '--test-reporter=tap', oracle];
const execWithoutCredentials = (cmd, argv, options) => execFileSync(cmd, argv, { ...options, env: {} });

async function call(bridge, name, args) {
	const response = await fetch(bridge.url, {
		method: 'POST',
		headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
		signal: AbortSignal.timeout(3000),
	});
	assert.equal(response.status, 200);
	const { result } = await response.json();
	assert.notEqual(result.isError, true);
	return JSON.parse(result.content[0].text);
}

async function implementThroughBridge(fixture, attemptId) {
	const [task] = fixture.store.getTaskPlan(fixture.runId).tasks;
	const worktreeDir = task.worktreeSubdir === 'worktree'
		? resolveWorktreeDir(fixture.runId, fixture.rootDir, 'worktree')
		: resolveTaskWorktreeDir(fixture.runId, task.taskId, fixture.rootDir);
	assert.ok(fs.existsSync(path.join(worktreeDir, '.git')));
	fs.mkdirSync(path.join(worktreeDir, pkg, 'src'), { recursive: true });
	for (const file of [note, oracle]) fs.writeFileSync(path.join(worktreeDir, file), '', { flag: 'wx' });
	const binding = { leaseFile: path.join(fixture.runtimeDir, 'pilot.sqlite'), attemptId };
	const bridge = await startPilotFixtureBridge({
		worktreeDir, allowedPathPrefixes: [pkg], readablePaths: [note, oracle], authoredPaths: [note, oracle],
		lease: binding, maxToolCalls: 4,
	});
	try {
		for (const [file, content] of [[note, body], [oracle, oracleBody]]) {
			const { hash, candidateRevision } = await call(bridge, 'read_file', { path: file });
			await call(bridge, 'propose_edit', {
				path: file, candidateRevision, expectedFileHash: hash, change: { kind: 'replace', content },
			});
		}
		const checked = verifyPilotFixtureCompletion({
			proposal: { summary: complete.summary },
			fence: bridge.revokeAndDrain(),
			attemptId: binding.attemptId,
			task: {
				worktreeDir, runId: fixture.runId, taskId: task.taskId,
				authoredPaths: [note], authoredTestPaths: [oracle], allowedPathPrefixes: [pkg],
				acceptanceCriteria: ['AC-01: Feature is visible. Given an authorized candidate. Then the feature is enabled.'],
				acceptanceEvidenceCommand: testArgv,
			},
			execCli: execWithoutCredentials,
		});
		assert.equal(checked.status, 'verified', JSON.stringify(checked));
		return checked;
	} finally {
		await bridge.close();
	}
}

for (const mode of ['passed', 'red-preflight', 'missing-authorship', 'matching-vendor', 'unresolved-vendor']) {
	test(`bridge candidate traverses real graph delivery gates: ${mode}`, async (t) => {
		const preflightStatus = mode === 'red-preflight' ? 'FAIL' : 'OK';
		const scopeId = 'offline-graph-fixture';
		let anchor;
		const fixture = makeRealGraphFixture('pilot-fixture-delivery', [billingProposal()], {
			preflightStatus,
			async onBoundary(boundary) {
				if (boundary === 'plan-frozen-transition-recorded') {
					const snapshot = fixture.store.getRun(fixture.runId);
					const [task] = fixture.store.getTaskPlan(fixture.runId).tasks;
					const baseTreeSha = fixture.gitCli('git', ['rev-parse', `${fixture.baseCommitSha}^{tree}`], {
						cwd: fixture.rootDir, encoding: 'utf8',
					}).trim();
					anchor = {
						scopeId, taskId: task.taskId, baseTreeSha,
						taskPlanHash: snapshot.taskPlanHash, approvedSpecHash: snapshot.approvedSpecHash,
					};
					fixture.store.recordEvent(pilotLineageStartedEvent(snapshot, anchor));
				}
				if (boundary !== 'review-evaluated-transition-recorded' || mode === 'missing-authorship') return;
				const snapshot = fixture.store.getRun(fixture.runId);
				const paths = [note, oracle];
				assert.equal(computeWorktreeDigest(snapshot.worktreePath, paths), accepted.candidateDigest);
				const changedPaths = fixture.gitCli('git', ['diff-tree', '--no-commit-id', '--name-only', '-r',
					anchor.baseTreeSha, snapshot.targetTreeSha], { cwd: snapshot.worktreePath, encoding: 'utf8' });
				assert.deepEqual(changedPaths.trim().split('\n').sort(), paths.sort());
				fixture.store.recordEvent(pilotContributionEvent(snapshot, anchor, {
					attempt: 1, parentTreeSha: anchor.baseTreeSha, treeSha: snapshot.targetTreeSha,
					author, inputHash: 'a'.repeat(64),
				}));
			},
		});
		t.after(() => fixture.close());
		let accepted;
		let author;
		fixture.governor.script.push(
			async (request) => {
				const operationId = pilotOperationId(fixture.runId, anchor, 1);
				const attemptId = 'c0d95db2-3202-4c54-8394-defd2c19c2e0';
				const snapshot = fixture.store.getRun(fixture.runId);
				fixture.store.recordEvent(pilotAttemptBoundEvent(snapshot, anchor, {
					attempt: 1, parentTreeSha: anchor.baseTreeSha, inputHash: 'a'.repeat(64),
				}));
				accepted = await implementThroughBridge(fixture, attemptId);
				author = {
					scopeId, canonicalVendor: 'openai', roleId: 'implementer', operationId, attemptId,
					inputHash: 'a'.repeat(64), evidenceHash: 'b'.repeat(64),
				};
				return { operationId: request.operationId, output: { action: complete }, synthetic: true, usageRecordIds: [] };
			},
			{ action: complete },
			{ status: 'PASS', summary: 'Offline implementation review', findings: [] },
			{ __role: 'critic', status: 'PASS', canonicalVendor: { 'matching-vendor': 'openai', 'unresolved-vendor': 'other' }[mode] ?? 'google', findings: [] },
		);
		const approved = await reachSpecApproved(fixture, fixture.defaultGoal, { authorVendor: 'anthropic' });
		const envelope = createDefaultAuthorizationEnvelope({
			rootDir: fixture.rootDir, runId: fixture.runId, approvedSpecHash: approved.approvedSpecHash,
			baseCommitSha: fixture.baseCommitSha, allowedPackages: [pkg], allowedPathPrefixes: [pkg],
			maxSemanticRepairs: 0,
		});
		const exec = fixture.runtime.execCli;
		let hostChecks = 0;
		fixture.runtime.execCli = (cmd, argv, opts) => {
			if (cmd === 'pnpm' && argv.includes('agent:verify')) {
				hostChecks++;
				assert.match(execWithoutCredentials(testArgv[0], testArgv.slice(1), {
					cwd: opts.cwd, encoding: 'utf8', timeout: 5000,
				}), /ok 1 - holds the approved outcome/);
			}
			return exec(cmd, argv, opts);
		};
		const terminal = await fixture.runtime.authorize(approved, envelope);
		assert.equal(accepted?.candidateRevision, 2, JSON.stringify(terminal.lastError));
		assert.equal(hostChecks, 1, JSON.stringify(terminal.lastError));
		const events = fixture.store.listEvents(fixture.runId);
		const qa = fixture.store.listCriticReviews(fixture.runId).filter(({ phase }) => phase === 'qa');
		const qaCall = fixture.governor.calls.find(({ attribution }) => attribution?.phase === 'qa');
		const head = fixture.gitCli('git', ['rev-parse', 'HEAD'], { cwd: fixture.rootDir, encoding: 'utf8' }).trim();
		assert.equal(head, fixture.baseCommitSha);
		if (preflightStatus === 'FAIL') {
			assert.equal(terminal.state, 'ESCALATED');
			assert.equal(qa.length, 0);
			assert.equal(qaCall, undefined);
			assert.equal(events.some(({ eventType }) => eventType === 'RUN_READY_FOR_GIT_APPROVAL'), false);
			return;
		}
		if (mode !== 'passed') {
			assert.equal(terminal.state, 'BLOCKED');
			assert.equal(terminal.blockedReason, {
				'missing-authorship': 'AUTHOR_VENDOR_UNKNOWN',
				'matching-vendor': 'IDENTICAL_REVIEWER_VENDOR',
				'unresolved-vendor': 'CRITIC_REVIEW_FAILED',
			}[mode]);
			assert.equal(qa.length, 0);
			assert.equal(events.some(({ eventType }) => eventType === 'RUN_READY_FOR_GIT_APPROVAL'), false);
			assert.equal(qaCall !== undefined, mode !== 'missing-authorship');
			return;
		}
		assert.equal(terminal.state, 'READY_FOR_GIT_APPROVAL', JSON.stringify(terminal.lastError));
		assert.equal(qa.length, 1);
		assert.deepEqual(qaCall?.routingConstraints?.excludedVendors, ['openai']);
		assert.equal(qa[0].reviewerVendor, 'google');
		assert.equal(fs.readFileSync(path.join(terminal.worktreePath, note), 'utf8'), body);
		assert.equal(computeWorktreeDigest(terminal.worktreePath, [note, oracle]), accepted.candidateDigest);
		const binding = fixture.artifacts.readJson(terminal.preflightBindingArtifact);
		assert.equal(binding.canonical, true);
		assert.equal(binding.targetTreeSha, terminal.targetTreeSha);
		const ready = events.find(({ eventType }) => eventType === 'RUN_READY_FOR_GIT_APPROVAL');
		assert.equal(ready.payload.targetTreeSha, binding.targetTreeSha);
		assert.ok(ready.payload.verificationEvidenceHash);
	});
}
