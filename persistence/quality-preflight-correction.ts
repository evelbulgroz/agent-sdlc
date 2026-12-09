import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { affectedCorrectionTasks } from '../execution/correction-rematerialization.ts';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { assertTaskPlanHash, validateEvent, validateRuntimeState } from '../policy/contracts.ts';
import { GIT_SHA, HASH_PATTERN, IDENTIFIER_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import type { RunAuthorizationRecord, TaskPlan } from '../policy/contracts.ts';
import type { TaskRevision } from '../policy/contracts/quality-schema.ts';
import type { createQualityBudget } from './quality-budget.ts';
import type { QualityPreflightCorrection } from './quality-corrections.ts';
import { invalidateCorrectionEvidence } from './quality-correction-invalidation.ts';
import { assertSafeQualityPath, qualityFailure, type QualityStorage } from './quality-storage.ts';

const hash = z.string().regex(HASH_PATTERN);
const id = z.string().regex(IDENTIFIER_PATTERN);
const BasisSchema = z.strictObject({
	runId: z.string(), approvedSpecHash: hash, taskPlanHash: hash, authorizationHash: hash,
	candidateTreeSha: z.string().regex(GIT_SHA), ownerTaskId: id, qualityPolicyHash: hash, budgetLedgerHash: hash,
	expectedRevisions: z.array(z.strictObject({ taskId: id, executionRevision: z.number().int().nonnegative(),
		patchHash: hash })).min(1),
	affectedTaskIds: z.array(id).min(1),
});
const RecordSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'), bindingHash: hash, failureArtifactHash: hash, basis: BasisSchema,
});

export function createQualityPreflightCorrection(
	storage: QualityStorage, budget: ReturnType<typeof createQualityBudget>, databasePath: string,
	dependencies: {
		getAuthorization(runId: string): Readonly<RunAuthorizationRecord> | null;
		getTaskPlan(runId: string): Readonly<TaskPlan> | null;
		getTaskRevision(runId: string, taskId: string, revision: number): TaskRevision | null;
		assertCompletedRevision(revision: TaskRevision): void;
		revisionId(taskId: string, revision: number): string;
		closureId(checkpointId: string, revision: number): string;
	},
) {
	return function beginPreflightQualityCorrection(
		runId: string, basisArtifact: string, activate: (correction: QualityPreflightCorrection) => void,
	): QualityPreflightCorrection {
		return storage.ctx.transaction(() => {
			if (typeof activate !== 'function') qualityFailure('Preflight correction requires an atomic activation');
			const artifact = z.object({ storage_path: z.string() }).optional().parse(storage.ctx.database
				.prepare('SELECT storage_path FROM artifacts WHERE hash=?').get(basisArtifact));
			if (!HASH_PATTERN.test(basisArtifact) || !artifact) qualityFailure('Preflight repair basis artifact missing');
			const file = assertSafeQualityPath(path.dirname(databasePath), artifact.storage_path);
			if (!fs.existsSync(file) || !fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) {
				qualityFailure('Preflight repair basis artifact missing');
			}
			const contents = fs.readFileSync(file, 'utf8');
			if (sha256(contents) !== basisArtifact) qualityFailure('Preflight repair basis artifact corrupt');
			const record = RecordSchema.parse(JSON.parse(contents));
			const row = z.object({ state_json: z.string() }).optional().parse(storage.ctx.database
				.prepare('SELECT state_json FROM runs WHERE run_id=?').get(runId));
			if (!row) qualityFailure('Preflight repair run missing');
			const state = validateRuntimeState(JSON.parse(row.state_json));
			const metadata = state.lastError?.metadata;
			const rawCard = metadata?.preflightRepairCard;
			const card = z.object({ bindingHash: hash, binding: z.object({ runId: z.string(),
				runtimeRevision: z.number().int().nonnegative(), taskId: id, candidateTreeSha: z.string().regex(GIT_SHA),
				failureArtifactHash: hash }).passthrough() }).strict().safeParse(rawCard);
			if (!card.success || state.state !== 'ESCALATED' || state.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_CONSUMED' ||
				state.pendingInterruptId || state.taskPlanFrozen !== true || metadata?.preflightRepairConsumed !== true ||
				metadata.preflightRepairAction !== 'approve-preflight-repair' || metadata.preflightRepairStarted === true ||
				metadata.preflightQualityRepairBasisArtifact !== basisArtifact ||
				card.data.bindingHash !== sha256(card.data.binding) || card.data.bindingHash !== record.bindingHash ||
				card.data.binding.runId !== runId || card.data.binding.taskId !== record.basis.ownerTaskId ||
				card.data.binding.runtimeRevision + 2 !== state.runtimeRevision ||
				card.data.binding.candidateTreeSha !== record.basis.candidateTreeSha ||
				card.data.binding.failureArtifactHash !== record.failureArtifactHash ||
				metadata.failurePacketArtifact !== record.failureArtifactHash || state.runId !== record.basis.runId ||
				state.approvedSpecHash !== record.basis.approvedSpecHash ||
				state.taskPlanHash !== record.basis.taskPlanHash || state.targetTreeSha !== record.basis.candidateTreeSha) {
				qualityFailure('Preflight repair basis does not match the consumed approval');
			}
			const eventRow = z.object({ event_json: z.string() }).optional().parse(storage.ctx.database
				.prepare('SELECT event_json FROM events WHERE run_id=? AND runtime_revision=? AND event_type=?')
				.get(runId, state.runtimeRevision, 'RUN_BLOCKED'));
			const event = eventRow ? validateEvent(JSON.parse(eventRow.event_json)) : null;
			if (!event || event.payload.basisArtifact !== basisArtifact ||
				event.payload.bindingHash !== record.bindingHash || event.payload.taskId !== record.basis.ownerTaskId) {
				qualityFailure('Preflight repair stage event missing');
			}
			const auth = dependencies.getAuthorization(runId);
			const plan = dependencies.getTaskPlan(runId);
			if (!auth || sha256(auth) !== record.basis.authorizationHash || !plan || plan.schemaVersion !== '2.0.0' ||
				!plan.slices || plan.qualityPolicyHash !== record.basis.qualityPolicyHash ||
				plan.baseCommitSha !== auth.baseCommitSha || budget.budgetHash(runId) !== record.basis.budgetLedgerHash) {
				qualityFailure('Preflight repair authorization or quality budget changed');
			}
			captureCandidateInventory({ worktreeDir: state.integrationWorktreePath || state.worktreePath || '',
				baseCommitSha: auth.baseCommitSha, targetTreeSha: record.basis.candidateTreeSha });
			assertTaskPlanHash(plan, state.taskPlanHash);
			if (sha256(plan.integrationOrder) !== sha256(record.basis.expectedRevisions.map(item => item.taskId)) ||
				sha256(affectedCorrectionTasks({ ...plan, slices: plan.slices }, [record.basis.ownerTaskId])) !==
					sha256(record.basis.affectedTaskIds)) qualityFailure('Preflight repair revision scope changed');
			const correctionId = `preflight-${record.bindingHash.slice(0, 40)}`;
			function finish(correction: QualityPreflightCorrection): QualityPreflightCorrection {
				activate(correction);
				const updatedRow = z.object({ state_json: z.string() }).optional().parse(storage.ctx.database
					.prepare('SELECT state_json FROM runs WHERE run_id=?').get(runId));
				const updated = updatedRow ? validateRuntimeState(JSON.parse(updatedRow.state_json)) : null;
				const activationRow = z.object({ event_json: z.string() }).optional().parse(storage.ctx.database
					.prepare('SELECT event_json FROM events WHERE run_id=? AND runtime_revision=? AND event_type=?')
					.get(runId, state.runtimeRevision + 1, 'RUN_BLOCKED'));
				const activation = activationRow ? validateEvent(JSON.parse(activationRow.event_json)) : null;
				if (!updated || updated.runtimeRevision !== state.runtimeRevision + 1 ||
					updated.state !== 'ESCALATED' || updated.blockedReason !== state.blockedReason ||
					updated.targetTreeSha !== state.targetTreeSha ||
					updated.lastError?.metadata?.preflightQualityRepairBasisArtifact !== basisArtifact ||
					updated.lastError.metadata.preflightQualityCorrectionId !== correctionId ||
					updated.lastError.metadata.preflightRepairStarted === true ||
					!activation || activation.payload.correctionId !== correctionId ||
					activation.payload.bindingHash !== record.bindingHash || activation.payload.basisArtifact !== basisArtifact) {
					qualityFailure('Preflight correction activation transition missing');
				}
				return correction;
			}
			const existing = storage.get<QualityPreflightCorrection>(runId, 'correction', correctionId);
			if (existing) {
				if (existing.source !== 'preflight' || existing.basisArtifact !== basisArtifact) {
					qualityFailure('Preflight correction identity collision');
				}
				return finish({ ...existing, status: (storage.status(runId, 'correction', correctionId) ??
					existing.status) as QualityPreflightCorrection['status'] });
			}
			if (storage.list<{ correctionId: string }>(runId, 'correction').some(item =>
				storage.status(runId, 'correction', item.correctionId) !== 'completed')) {
				qualityFailure('Another quality correction is incomplete');
			}
			for (const expected of record.basis.expectedRevisions) {
				const selected = z.object({ execution_revision: z.number().int(), eligible: z.number().int() }).optional().parse(
					storage.ctx.database.prepare('SELECT execution_revision,eligible FROM quality_current_revisions WHERE run_id=? AND task_id=?')
						.get(runId, expected.taskId));
				const revision = dependencies.getTaskRevision(runId, expected.taskId, expected.executionRevision);
				if (!selected || selected.eligible !== 1 || selected.execution_revision !== expected.executionRevision ||
					!revision || revision.patchHash !== expected.patchHash) qualityFailure('Preflight repair selected revision changed');
				dependencies.assertCompletedRevision(revision);
			}
			const correction: QualityPreflightCorrection = {
				runId, correctionId, source: 'preflight', basisArtifact,
				binding: { runId, bindingHash: record.bindingHash, expectedRevisions: record.basis.expectedRevisions,
					affectedTaskIds: record.basis.affectedTaskIds }, status: 'invalidated',
			};
			storage.put(runId, 'correction', correctionId, correction);
			invalidateCorrectionEvidence(storage, dependencies, { runId, correctionId,
				affectedTaskIds: correction.binding.affectedTaskIds, expectedRevisions: correction.binding.expectedRevisions });
			storage.status(runId, 'correction', correctionId, 'invalidated');
			return finish(correction);
		});
	};
}
