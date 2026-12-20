import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RepositoryModelGovernor } from '../../../adapters/model-governor.ts';
import { computeWorktreeDigest } from '../../../execution/minimal-verification.ts';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { CriticReviewAdapter } from '../../../review/critic-review.ts';
import { reserveObligatedCallbacks } from '../../../review/obligation-case-excerpt.ts';
import { reviewPilotTaskCandidate } from '../../../workflow/pilot-task-review.ts';

export const fixtureQa = { phase: 'qa', profile: 'critic-review', routeId: 'xai-grok-quality', model: 'grok-4.7', vendor: 'xai' };

export async function reviewFixtureCandidate({
	root, arm, worktreeDir, tasks, runId, scopeId, registrationHash, ledger, governorPath, executeOptions, packageEvidence,
}) {
	const expected = new Map();
	for (const task of tasks) {
		for (const { path: file, before, after } of task.edits) {
			const prior = expected.get(file);
			if (prior) assert.equal(prior.after, before);
			expected.set(file, { before: prior ? prior.before : before, after });
		}
	}
	assert.ok(expected.size > 0);
	const scope = [...expected.keys()].sort();
	const candidateDigest = computeWorktreeDigest(worktreeDir, scope);
	const reviewDir = fs.mkdtempSync(path.join(root, `qa-${arm}-`));
	const beforeFile = path.join(reviewDir, 'before');
	const diff = scope.map(file => {
		const candidate = path.join(worktreeDir, file);
		const { before, after } = expected.get(file);
		assert.equal(fs.readFileSync(candidate, 'utf8'), after);
		fs.writeFileSync(beforeFile, before);
		const compared = spawnSync('/usr/bin/diff', ['-u', '--label', `a/${file}`, '--label', `b/${file}`, beforeFile, candidate],
			{ env: {}, encoding: 'utf8', timeout: 5000, maxBuffer: 256_000 });
		assert.ifError(compared.error);
		assert.equal(compared.status, before === after ? 0 : 1, compared.stderr);
		return compared.stdout;
	}).join('');
	const touchedFiles = scope.map(file => ({ path: file, content: fs.readFileSync(path.join(worktreeDir, file), 'utf8') }));
	const acceptanceCriteria = tasks.flatMap(task => task.acceptanceCriteria ?? []);
	const testExcerpts = packageEvidence.caseIds.length > 0
		? reserveObligatedCallbacks(packageEvidence.caseIds, touchedFiles, 20_480) : undefined;
	const testOutput = JSON.stringify({ candidateDigest, paths: scope, packageEvidence });
	const artifactHash = sha256({ diff, acceptanceCriteria, testOutput, testExcerpts });
	const { routeId, vendor, model } = fixtureQa;
	let dispatched = 0;
	const port = new RepositoryModelGovernor({
		governorPath,
		pilotApi: { scopeId, registrationHash, routes: [fixtureQa] },
		executeOptions: { ...executeOptions, adapters: new Map([[routeId, {
			routeId,
			async execute({ prompt }) {
				assert.equal(++dispatched, 1);
				assert.ok(prompt.includes(testOutput), 'Packed QA prompt omitted the candidate-bound test evidence');
				assert.ok(packageEvidence.caseIds.every(caseId => prompt.includes(`@case ${caseId}`)));
				return { status: 'succeeded', output: { status: 'PASS', findings: [] },
					usage: { promptTokens: 100, completionTokens: 12, source: 'provider' } };
			},
		}]]) },
	});
	const governor = {
		getRunOperations: port.getRunOperations.bind(port),
		execute(request) {
			assert.deepEqual(request.routingConstraints.excludedVendors, ['openai']);
			return port.execute(request);
		},
	};
	if (packageEvidence.caseIds.length) {
		const result = await reviewPilotTaskCandidate({
			runId, governor, worktreeDir, reviewDir, scope, diff, acceptanceCriteria, touchedFiles,
			packageEvidence: { ...packageEvidence, candidateDigest },
			measureCandidate: () => computeWorktreeDigest(worktreeDir, scope),
			expectedCases: packageEvidence.caseIds, taskIds: tasks.map(task => task.taskId), route: fixtureQa,
			settlementHash(operationId) {
				const attempt = ledger.inspect(scopeId).attempts.at(-1);
				if (attempt?.request.operationId === operationId && attempt.request.runId === runId &&
					attempt.request.phase === 'qa' && attempt.request.routeId === routeId && attempt.usage?.kind === 'complete') {
					return attempt.quiescenceHash;
				}
			},
		});
		assert.equal(result.status, 'PASS');
		assert.equal(result.artifactHash, artifactHash);
		return { ...result, arm, synthetic: true };
	}
	const critic = new CriticReviewAdapter({ rootDir: worktreeDir, reviewBaseDir: reviewDir, governor });
	const result = await critic.executeReview({
		runId, phase: 'qa', scope: artifactHash, authorVendors: ['openai'], acceptanceCriteria,
		diff, touchedFiles, testExcerpts, testOutput,
		artifactHash, groundingRootDir: worktreeDir, preferredRouteIds: [routeId],
		requireUntruncatedInput: true, requireCanonicalReviewer: true,
	});
	assert.equal(result.status, 'PASS');
	assert.equal(result.reviewerVendor, vendor);
	assert.equal(result.reviewerModel, model);
	assert.equal(result.artifactHash, artifactHash);
	assert.equal(computeWorktreeDigest(worktreeDir, scope), candidateDigest);
	const attempt = ledger.inspect(scopeId).attempts.at(-1);
	assert.equal(attempt?.request.operationId, result.operationId);
	assert.equal(attempt.request.runId, runId);
	assert.equal(attempt.request.phase, 'qa');
	assert.equal(attempt.request.routeId, routeId);
	assert.ok(attempt.quiescenceHash && attempt.usage?.kind === 'complete');
	return { arm, vendor, model, candidateDigest, artifactHash, caseIds: packageEvidence.caseIds,
		operationId: result.operationId, settlementHash: attempt.quiescenceHash, synthetic: true };
}
