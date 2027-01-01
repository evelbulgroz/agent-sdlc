import fs from 'node:fs';
import path from 'node:path';
import { validateOperationRequest } from '@evelbulgroz/model-usage-govenor/policy';
import { sha256 } from '../policy/contracts.ts';
import { runCheckpointQaCritic } from '../review/qa-checkpoint.ts';
import { policy as baseline } from './quality-test-support.ts';
import { makeFixture } from './test-support.mjs';

const hex = (char) => char.repeat(64);

/**
 * Plan builder shared by every scripted-run case. Each vertical slice owns one obligation and
 * `receiptsPerSlice` receipts; an enabling slice owns a task but no obligation, receipt or QA review.
 */
export function buildScriptedPlan({ slices, receiptsPerSlice = 1, enablingSlice = false }) {
	const sliceIds = Array.from({ length: slices }, (_, index) => `slice-${index + 1}`);
	const allSlices = [...(enablingSlice ? [{ sliceId: 'enable', kind: 'enabling', dependsOn: [] }] : []),
		...sliceIds.map(sliceId => ({ sliceId, kind: 'vertical', dependsOn: enablingSlice ? ['enable'] : [] }))];
	const tasks = allSlices.map(slice => ({ taskId: `task-${slice.sliceId}`, sliceId: slice.sliceId }));
	const obligations = sliceIds.map((sliceId, index) => ({
		obligationId: `visible-${index + 1}`, criterionId: `AC-0${index + 1}`, caseId: `AC-0${index + 1}.1`,
		owner: { kind: 'slice', id: sliceId }, observableOutcome: `Slice ${index + 1} is visible`,
		setupAction: 'Read value', expectedResult: 'Value is ready', layer: 'unit', requiredCapabilities: [],
		implementationPaths: [`src/code-${index + 1}.ts`], testCases: [{ file: 'src/code.spec.ts', caseKey: `ready-${index + 1}` }],
		adapterBindingHash: hex('1'), profileId: 'unit',
	}));
	const receipts = sliceIds.flatMap((sliceId, index) => Array.from({ length: receiptsPerSlice }, (_, n) => ({
		receiptHash: sha256({ sliceId, n }), sliceId, status: 'passed',
		dischargedObligationIds: n === 0 ? [obligations[index].obligationId] : [],
	})));
	const acceptanceCriteria = sliceIds.map((_, index) => `AC-0${index + 1}: Slice ${index + 1} is visible. Given the value. Then it is ready. Cases: AC-0${index + 1}.1: ready.`);
	return { slices: allSlices, tasks, obligations, receipts, sliceIds, acceptanceCriteria };
}

/** Zero-cost in-process run: real store, budget and QA checkpoint; only the governor `execute` is scripted. */
export function createScriptedRun(t, options = {}) {
	const shape = buildScriptedPlan({ slices: options.slices ?? 1, ...options });
	const f = makeFixture('scripted-run');
	t.after(() => f.close());
	const initial = f.runtime.initialize({ runId: f.runId, goal: 'Scripted multi-slice run' });
	const worktreeDir = path.join(f.runtimeDir, 'candidate');
	fs.mkdirSync(path.join(worktreeDir, 'src'), { recursive: true });
	for (const [index] of shape.sliceIds.entries()) fs.writeFileSync(path.join(worktreeDir, `src/code-${index + 1}.ts`), 'export const ready = true;\n');
	fs.writeFileSync(path.join(worktreeDir, 'src/code.spec.ts'),
		shape.sliceIds.map((_, index) => `test('ready-${index + 1} @case AC-0${index + 1}.1', () => { assert.equal(ready, true); });\n`).join(''));
	const policy = { ...baseline, followUpDispatches: 0,
		review: { maxLogicalDispatches: options.maxLogicalDispatches ?? 16, maxPhysicalCalls: options.maxPhysicalCalls ?? 16,
			maxInputTokens: 1_000_000, maxOutputTokens: 100_000 } };
	f.store.quality.initializeBudget({
		schemaVersion: '1.0.0', runId: f.runId, qualityPolicyHash: sha256(policy), revision: 0,
		counters: { executionInvocations: 0, executionDurationMs: 0, logicalDispatches: 0, physicalCalls: 0, inputTokens: 0, outputTokens: 0 },
		reservations: [],
	}, policy);
	const byReceipt = new Map(shape.receipts.map(receipt => [receipt.receiptHash, receipt]));
	f.store.quality.getEvidenceCompletionByReceiptHash = (_runId, hash) => {
		const receipt = byReceipt.get(hash);
		const index = shape.sliceIds.indexOf(receipt.sliceId);
		return { receipt, invocation: { status: 'completed' }, report: { cases: [{
			file: 'src/code.spec.ts', caseKey: `ready-${index + 1}`, obligationIds: receipt.dischargedObligationIds,
			outcome: 'passed', exercisedCapabilities: [], attempts: [{ index: 0, outcome: 'passed', durationMs: 1 }] }] } };
	};
	f.store.quality.getReceiptByHash = (_runId, hash) => byReceipt.get(hash) ?? null;
	const closures = [];
	f.store.quality.listClosures = () => closures;
	const raw = [], attempts = [], operations = {};
	const governor = {
		synthetic: false,
		getRunOperations: () => ({}),
		getRunUsageLedger: () => ({ runId: f.runId, operations, attempts, reservations: [] }),
		async execute(request) {
			validateOperationRequest(request);
			raw.push(request);
			const usageRecordId = `usage-${raw.length}`;
			attempts.push({ operationId: request.operationId, usageRecordId,
				charge: { promptTokens: 10, completionTokens: 5, totalTokens: 15, physicalCalls: 1, costMicrousd: 0, premiumRequestUnits: 0 } });
			operations[request.operationId] = { state: 'succeeded', usageRecordIds: [usageRecordId] };
			try { await options.beforeExecute?.(request, raw.length); } catch (error) {
				operations[request.operationId].state = 'failed';
				throw error;
			}
			return { operationId: request.operationId, usageRecordIds: [usageRecordId],
				output: { status: 'PASS', findings: [] }, route: { canonicalVendor: 'openai', model: 'offline' } };
		},
	};
	const sliceRequest = (sliceId, kind = 'slice') => {
		const isFinal = kind === 'final';
		const index = isFinal ? shape.sliceIds.length : shape.sliceIds.indexOf(sliceId);
		const binding = { runId: f.runId, approvedSpecHash: hex('a'), taskPlanHash: hex('b'), qualityPolicyHash: sha256(policy),
			checkpointId: sliceId, checkpointKind: kind, ownerId: sliceId, candidateRevision: 0, baseCommitSha: 'c'.repeat(40),
			treeSha: String(index + 1).padStart(40, 'd'), revisionSetHash: hex('e'), preparationHash: hex('f') };
		const receiptHashes = shape.receipts.filter(receipt => isFinal || receipt.sliceId === sliceId).map(receipt => receipt.receiptHash);
		const closure = { binding, receiptHashes, status: 'reviewing', selectedRevisions: [] };
		const snapshot = { ...initial, state: 'REVIEWING_QA', authorVendor: 'google', taskPlanFrozen: true,
			approvedSpecHash: binding.approvedSpecHash, taskPlanHash: binding.taskPlanHash, qualityCheckpointKind: kind, ...(isFinal ? { preflightBindingArtifact: 'scripted-preflight-binding' } : {}),
			qualityCheckpointBindingHash: sha256(binding) };
		const context = { policy, worktreeDir, closure,
			plan: { schemaVersion: '2.0.0', tasks: shape.tasks, slices: shape.slices, evidenceObligations: shape.obligations } };
		return { runtime: { runtimeStore: f.store, artifactStore: f.artifacts, registry: f.registry, governor }, snapshot, context };
	};
	return { ...f, shape, raw, closures, policy, budget: () => f.store.quality.getBudget(f.runId),
		/** Runs slice QA through the production checkpoint and records the accepted closure. */
		async runSlice(sliceId) {
			const request = sliceRequest(sliceId);
			const result = await runCheckpointQaCritic(request);
			if (result.status === 'PASS') closures.push({ ...request.context.closure, status: 'accepted' });
			return result;
		},
		/** Runs the final review over every accepted slice through the production checkpoint. */
		async runFinal() {
			return runCheckpointQaCritic(sliceRequest('final', 'final'));
		},
		intentFor(operationId) {
			const reservation = this.budget().reservations.find(entry => entry.operationId === operationId);
			return reservation ? f.store.quality.getQaDispatchIntent(f.runId, operationId) : undefined;
		},
		reservations: () => f.store.quality.getBudget(f.runId).reservations,
		intents: () => f.store.quality.getBudget(f.runId).reservations.map(entry =>
			f.store.quality.getQaDispatchIntent(f.runId, entry.operationId)).filter(Boolean),
	};
}
