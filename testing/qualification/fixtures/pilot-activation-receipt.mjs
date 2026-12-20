import assert from 'node:assert/strict';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { hashPilotActivationManifest } from '../../../policy/pilot-activation-manifest.ts';
import { checkpointQaDispatchSlot } from '../../../review/qa-dispatch-slot.ts';

export function collectArmEvidence({ store, terminal, author, accepted, brief, requestedModel, routeId, usageLedger }) {
	const { runId, targetTreeSha } = terminal;
	const closures = store.quality.listClosures(runId);
	const final = closures.find(({ binding }) => binding.checkpointKind === 'final');
	assert.equal(final?.status, 'accepted');
	assert.equal(final.binding.treeSha, targetTreeSha);
	assert.equal(final.binding.taskPlanHash, terminal.taskPlanHash);
	assert.equal(sha256(final.binding), terminal.qualityCheckpointBindingHash);
	assert.ok(final.receiptHashes.length > 0);
	const obligations = new Map(store.getTaskPlan(runId).evidenceObligations
		.map(({ obligationId, caseId }) => [obligationId, caseId]));
	const cases = new Set();
	for (const hash of final.receiptHashes) {
		const completion = store.quality.getEvidenceCompletionByReceiptHash(runId, hash);
		assert.equal(completion?.receipt.status, 'passed');
		assert.equal(completion.receipt.bindingHash, terminal.qualityCheckpointBindingHash);
		for (const entry of completion.report.cases) {
			assert.equal(entry.outcome, 'passed');
			for (const id of entry.obligationIds) {
				assert.ok(obligations.has(id));
				cases.add(obligations.get(id));
			}
		}
	}
	assert.deepEqual([...cases].sort(), [...new Set(obligations.values())].sort());
	const reviews = store.listCriticReviews(runId).filter(({ phase }) => phase === 'qa');
	const budget = store.quality.getBudget(runId);
	const qa = store.listEvents(runId).filter(({ eventType }) => eventType === 'QA_CRITIC_COMPLETED')
		.map(({ payload }) => {
			const closure = closures.find(({ binding }) => sha256(binding) === payload.qualityCheckpointBindingHash);
			assert.ok(closure);
			const { checkpointId, candidateRevision } = closure.binding;
			const slot = checkpointQaDispatchSlot({ runId, checkpointId, candidateRevision, attemptKey: payload.attemptKey },
				budget, reviews);
			assert.equal(slot.reservation?.status, 'consumed');
			const review = reviews.find(({ attemptKey }) => attemptKey === slot.dispatchAttemptKey);
			assert.equal(review?.artifactHash, payload.artifactHash);
			const { governorOperationId } = store.quality.getQaDispatchIntent(runId, slot.operationId);
			const operation = usageLedger.operations[governorOperationId];
			assert.equal(operation?.state, 'succeeded');
			assert.ok(operation.usageRecordIds.length > 0);
			assert.equal(payload.status, 'PASS');
			return {
				checkpoint: payload.qualityCheckpointKind, bindingHash: payload.qualityCheckpointBindingHash,
				reviewerVendor: review.reviewerVendor, reviewerModel: review.reviewerModel,
				operationId: governorOperationId, usageRecordIds: operation.usageRecordIds,
			};
		});
	assert.deepEqual(qa.map(({ checkpoint }) => checkpoint), ['slice', 'final']);
	return {
		runId, state: terminal.state, treeSha: targetTreeSha, candidateDigest: accepted.candidateDigest,
		frozenTaskPlanHash: terminal.taskPlanHash,
		comparisonTaskPlanHash: brief.taskPlanHash, baseBriefHash: sha256(brief),
		implementer: { operationId: author.operationId, vendor: author.canonicalVendor, requestedModel, routeId },
		evidence: {
			checkpointBindingHash: terminal.qualityCheckpointBindingHash,
			preflightBindingHash: terminal.preflightBindingArtifact,
			receiptHashes: final.receiptHashes, passedCaseIds: [...cases].sort(),
		},
		qa,
	};
}

export function buildRehearsalReceipt(manifest, arms, attempts, accounting) {
	const operations = attempts.map(({ request, attemptId, quiescenceHash, usage }) => ({
		runId: request.runId, phase: request.phase, routeId: request.routeId, mode: request.mode,
		operationId: request.operationId, attemptId, quiescenceHash, inputHash: request.inputHash,
		estimatedMicrousd: String(usage.estimatedMicrousd), usageCompleteness: usage.kind,
		usageAccountingSource: request.mode === 'cli-segment' ? 'codex-turn-usage' : 'fixture-api-usage',
	}));
	for (const arm of arms) {
		assert.equal(arm.comparisonTaskPlanHash, manifest.planning.expectedTaskPlanHash);
		assert.equal(arm.baseBriefHash, manifest.planning.expectedBaseBriefHash);
		assert.deepEqual(operations.filter(({ runId }) => runId === arm.runId).map(({ operationId }) => operationId),
			[arm.implementer.operationId, ...arm.qa.map(({ operationId }) => operationId)]);
	}
	const { baseCommitSha, approvedSpecHash, taskManifestHash, obligationsHash, expectedBaseBriefHash } = manifest.planning;
	return {
		schemaVersion: '1.0.0', kind: 'offline-activation-rehearsal', scoreable: false,
		manifestHash: hashPilotActivationManifest(manifest),
		bindings: { baseCommitSha, approvedSpecHash, taskManifestHash, obligationsHash,
			baseBriefHash: expectedBaseBriefHash, effectivePolicyHash: manifest.policy.effectivePolicyHash },
		budget: {
			scopeId: manifest.budget.scopeId, registrationHash: manifest.budget.registrationHash,
			ceilingMicrousd: String(manifest.budget.ceilingMicrousd),
			estimatedMicrousd: String(accounting.estimatedMicrousd), reservedMicrousd: String(accounting.reservedMicrousd),
			heldMicrousd: String(accounting.heldMicrousd), confirmedBilledMicrousd: null,
		},
		arms, operations,
	};
}
