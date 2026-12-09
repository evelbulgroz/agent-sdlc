import assert from 'node:assert/strict';
import test from 'node:test';
import { makePreflightRepairCard, parsePreflightRepairReply, readPreflightRepairCard } from './preflight-repair-card.ts';
import { computeContinuation } from './continuation.ts';
import { projectHostInvocation } from './host-invocation.ts';
import { mergePreflightRepairReply, preflightRepairResponse } from './preflight-repair-reply.ts';

function eligible() {
	const diagnostic = {
		pass: false, paths: ['pkg/src/a.ts'], testFile: 'pkg/test/a.spec.ts',
		candidateTreeSha: 'a'.repeat(40), failedArgv: ['pnpm', 'run', 'verify'],
	};
	return {
		runId: '2026-11-01-repair', runtimeRevision: 7, candidateTreeSha: diagnostic.candidateTreeSha,
		failedArgv: diagnostic.failedArgv, diagnostic, failureArtifactHash: 'b'.repeat(64),
		tasks: [{ taskId: 'impl', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['application'] }],
		allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'], protectedPaths: [], highRiskPaths: [],
		allowedOperations: { editIsolatedWorktree: true, createDetachedWorktree: true, runAllowlistedCommands: true },
		runRemaining: 2, taskRemaining: 1,
	};
}

test('@ac AC-01 @case AC-01.1 creates an immutable candidate, command, owner and budget binding', () => {
	const input = eligible();
	const card = makePreflightRepairCard(input);
	assert.equal(card.binding.taskId, 'impl');
	assert.deepEqual(card.binding.editablePaths, ['pkg/src/a.ts']);
	assert.equal(card.binding.runRemaining, 2);
	assert.equal(card.binding.taskRemaining, 1);
	assert.match(card.bindingHash, /^[a-f0-9]{64}$/);
	input.diagnostic.paths[0] = 'pkg/src/changed.ts';
	assert.deepEqual(card.binding.editablePaths, ['pkg/src/a.ts']);
	assert.deepEqual(card.binding.diagnostic.paths, ['pkg/src/a.ts']);
});

test('@ac AC-01 @case AC-01.2 no card is created for unsafe, ambiguous, or non-implementation ownership', () => {
	for (const change of [
		{ allowedPackages: ['elsewhere'] }, { allowedPathPrefixes: ['elsewhere'] },
		{ protectedPaths: ['pkg/src'] }, { highRiskPaths: ['pkg/src'] },
		{ protectedPaths: ['*.ts'] },
		{ tasks: [] }, { tasks: [{ taskId: 'tests', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['documentation'] }] },
		{ tasks: [{ taskId: 'one', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['domain'] },
			{ taskId: 'two', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['adapters'] }] },
		{ tasks: [{ taskId: 'one', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['domain'] },
			{ taskId: 'two', targetPackage: 'pkg', authoredPaths: ['pkg/src/a.ts'], deliveryLayers: ['adapters'], highRisk: true }] },
		{ tasks: [{ taskId: 'impl', targetPackage: 'pkg', pathPrefixes: ['pkg'], deliveryLayers: ['application'] }] },
		{ candidateTreeSha: 'c'.repeat(40) }, { failedArgv: ['other'] },
		{ allowedOperations: { editIsolatedWorktree: false, createDetachedWorktree: true, runAllowlistedCommands: true } },
	]) assert.equal(makePreflightRepairCard({ ...eligible(), ...change }), null);
	for (const file of ['pkg/a.spec.ts', 'pkg/a.oracle.spec.ts', 'pkg/test/a.test.ts']) {
		const input = eligible();
		input.diagnostic.paths = [file];
		input.tasks[0].authoredPaths = [file];
		assert.equal(makePreflightRepairCard(input), null);
	}
});

test('@ac AC-02 @case AC-02.3 exhausted or unknown budgets never offer a card', () => {
	for (const change of [{ runRemaining: 0 }, { taskRemaining: 0 }, { runRemaining: null }, { taskRemaining: -1 }]) {
		assert.equal(makePreflightRepairCard({ ...eligible(), ...change }), null);
	}
});

test('@ac AC-02 @case AC-02.4 replies must echo the exact binding and a recognized action', () => {
	const card = makePreflightRepairCard(eligible());
	assert.equal(parsePreflightRepairReply(card, { action: 'approve-preflight-repair', bindingHash: card.bindingHash }), 'approve-preflight-repair');
	assert.equal(parsePreflightRepairReply(card, { action: 'stop', bindingHash: card.bindingHash }), 'stop');
	for (const response of [
		null, {}, { action: 'approve-preflight-repair', bindingHash: 'c'.repeat(64) },
		{ action: 'approve-correction', bindingHash: card.bindingHash },
		{ action: 'stop', bindingHash: card.bindingHash, extra: true },
	]) assert.equal(parsePreflightRepairReply(card, response), null);
});

test('@ac AC-01 @case AC-01.1 a bound pending repair projects an answer card with distinct actions', () => {
	const input = eligible();
	const card = makePreflightRepairCard(input);
	const state = { runId: input.runId, runtimeRevision: input.runtimeRevision, targetTreeSha: input.candidateTreeSha,
		state: 'ESCALATED', blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
		lastError: { metadata: { preflightRepairCard: card, failurePacketArtifact: input.failureArtifactHash } } };
	const options = { authorization: { allowedPathPrefixes: ['pkg'] }, highRiskPaths: [] };
	assert.equal(readPreflightRepairCard(state, options.authorization, []), card);
	assert.deepEqual(computeContinuation(state, options), { action: 'answer', reason: 'HUMAN_RESPONSE_REQUIRED' });
	const projected = projectHostInvocation(state, options);
	assert.equal(projected.executable, true);
	assert.equal(projected.responseDocument.bindingHash, card.bindingHash);
	assert.deepEqual(projected.responseSlots.choices, ['approve-preflight-repair', 'stop']);
	assert.ok(projected.argv.includes('resume'));
	assert.deepEqual(projected.retry, { allowed: false, maxAdditionalInvocations: 0 });
});

test('@ac AC-02 @case AC-02.4 stale or unsafe pending repair metadata projects no executable card', () => {
	const input = eligible();
	const card = makePreflightRepairCard(input);
	const state = { runId: input.runId, runtimeRevision: input.runtimeRevision, targetTreeSha: input.candidateTreeSha,
		state: 'ESCALATED', blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
		lastError: { metadata: { preflightRepairCard: card, failurePacketArtifact: input.failureArtifactHash } } };
	const auth = { allowedPathPrefixes: ['pkg'] };
	for (const changed of [
		{ ...state, runtimeRevision: input.runtimeRevision + 1 },
		{ ...state, targetTreeSha: 'c'.repeat(40) },
		{ ...state, lastError: { metadata: { preflightRepairCard: card, failurePacketArtifact: 'd'.repeat(64) } } },
		{ ...state, lastError: { metadata: { preflightRepairCard: { ...card, bindingHash: 'e'.repeat(64) },
			failurePacketArtifact: input.failureArtifactHash } } },
	]) assert.equal(projectHostInvocation(changed, { authorization: auth, highRiskPaths: [] }).executable, false);
	assert.equal(projectHostInvocation(state, { authorization: { allowedPathPrefixes: ['elsewhere'] }, highRiskPaths: [] }).executable, false);
	assert.equal(projectHostInvocation(state, { authorization: auth, highRiskPaths: ['pkg/src'] }).executable, false);
});

test('@ac AC-02 @case AC-02.4 shell repair replies must explicitly echo the current binding', () => {
	const input = eligible();
	const offer = makePreflightRepairCard(input);
	const state = { runId: input.runId, runtimeRevision: input.runtimeRevision, targetTreeSha: input.candidateTreeSha,
		state: 'ESCALATED', blockedReason: 'PREFLIGHT_SEMANTIC_REPAIR_PENDING',
		lastError: { metadata: { preflightRepairCard: offer, failurePacketArtifact: input.failureArtifactHash } } };
	const card = projectHostInvocation(state, { authorization: { allowedPathPrefixes: ['pkg'] }, highRiskPaths: [] });
	const filled = { ...card.responseDocument, action: 'approve-preflight-repair' };
	const reply = { action: 'approve-preflight-repair', bindingHash: offer.bindingHash };
	assert.deepEqual(mergePreflightRepairReply(card, reply, filled), filled);
	assert.deepEqual(preflightRepairResponse(filled), reply);
	for (const bad of [{ action: 'approve-preflight-repair' }, { ...reply, bindingHash: 'd'.repeat(64) },
		{ ...reply, extra: true }, { ...filled, interruptId: 'stale' }]) {
		assert.throws(() => mergePreflightRepairReply(card, bad, filled), /malformed|stale/);
	}
});
