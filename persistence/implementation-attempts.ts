import { z } from 'zod';
import { assertTaskPlanHash, canonicalJson } from '../policy/contracts.ts';
import { IDENTIFIER_PATTERN, RUN_ID_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { GenerationRecords } from './generation-records.ts';
import type { QualityRecords } from './quality-records.ts';
import type { RunLedger, StoreContext } from './run-ledger.ts';
import type { TaskPlanRecords } from './task-plan-records.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const tree = z.string().regex(/^[a-f0-9]{40}$/);
const common = {
	runId: z.string().regex(RUN_ID_PATTERN),
	taskId: z.string().regex(IDENTIFIER_PATTERN),
	attemptId: z.string().regex(IDENTIFIER_PATTERN),
	inputTree: tree,
	runtimeRevision: z.number().int().nonnegative(),
};

const attemptInput = z.discriminatedUnion('phase', [
	z.strictObject({ ...common, phase: z.literal('task') }),
	z.strictObject({ ...common, phase: z.literal('semantic'), approvalDigest: hash }),
]);
export type ImplementationAttemptInput = z.infer<typeof attemptInput>;
type AttemptStore = Pick<StoreContext, 'transaction'> & Pick<RunLedger, 'getRun'> &
	Pick<GenerationRecords, 'getAuthorization'> & Pick<TaskPlanRecords, 'getTaskPlan'> & {
	quality: Pick<QualityRecords, 'listRevisionSelections' | 'getTaskRevision'>;
	database: { prepare(sql: string): { get(...args: (string | null)[]): unknown; run(...args: (string | number)[]): unknown } };
};
export type ImplementationAttemptClaimer = (
	input: ImplementationAttemptInput, now: Date,
) => ReturnType<typeof claimImplementationAttempt>;

const rowSchema = z.object({ input_json: z.string(), charged: z.union([z.literal(0), z.literal(1)]) });
const totalsSchema = z.object({ attempts: z.number().int().nonnegative(), debits: z.number().int().nonnegative() });

export function repairTotals(store: Pick<AttemptStore, 'database'>, runId: string, taskId?: string) {
	const task = taskId === undefined ? null : taskId;
	return totalsSchema.parse(store.database.prepare(`
		SELECT count(*) AS attempts, coalesce(sum(charged), 0) AS debits
		FROM implementation_attempts WHERE run_id = ? AND phase = ?
		AND (? IS NULL OR task_id = ?)
	`).get(runId, task === null ? 'semantic' : 'task', task, task));
}

export function readImplementationAttempt(store: Pick<AttemptStore, 'database'>, runId: string, attemptId: string) {
	const raw = store.database.prepare(`
		SELECT input_json, charged FROM implementation_attempts WHERE run_id = ? AND attempt_id = ?
	`).get(runId, attemptId);
	if (!raw) return null;
	const row = rowSchema.parse(raw);
	const input = attemptInput.parse(JSON.parse(row.input_json));
	if (input.runId !== runId || input.attemptId !== attemptId) {
		throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Implementation attempt identity does not match its stored key');
	}
	return { input, debited: row.charged === 1 };
}

export function readLatestTaskImplementationAttempt(store: Pick<AttemptStore, 'database'>, runId: string, taskId: string) {
	const key = z.object({ attempt_id: z.string().regex(IDENTIFIER_PATTERN) }).optional().parse(store.database.prepare(`
		SELECT attempt_id FROM implementation_attempts WHERE run_id = ? AND task_id = ? AND phase = 'task'
		ORDER BY rowid DESC LIMIT 1
	`).get(runId, taskId));
	return key ? readImplementationAttempt(store, runId, key.attempt_id) : null;
}

export function claimImplementationAttempt(store: AttemptStore, input: ImplementationAttemptInput, now: Date) {
	const parsed = attemptInput.safeParse(input);
	if (!parsed.success) throw new SdlcError('INVALID_INPUT', 'Implementation attempt binding is invalid');
	const request = parsed.data;
	const { runId, taskId, attemptId } = request;
	return store.transaction(() => {
		const run = store.getRun(runId);
		if (run.repairAccountingVersion !== '1.0.0' || !run.taskPlanFrozen) {
			throw new SdlcError('POLICY_VIOLATION', 'Implementation attempts require the versioned frozen run');
		}
		const key = canonicalJson(request);
		const persisted = readImplementationAttempt(store, runId, attemptId);
		if (persisted) {
			if (canonicalJson(persisted.input) !== key) {
				throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Implementation attempt ID has a different binding');
			}
			return { disposition: 'already-claimed' as const, debited: persisted.debited };
		}
		if (run.runtimeRevision !== request.runtimeRevision) {
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Runtime changed before implementation attempt admission');
		}
		const auth = store.getAuthorization(runId);
		const plan = store.getTaskPlan(runId);
		if (!auth || !plan || !auth.allowedOperations.editIsolatedWorktree ||
			auth.approvedSpecHash !== run.approvedSpecHash || auth.approvedPlanPolicyHash !== run.approvedPlanPolicyHash ||
			auth.baseCommitSha !== plan.baseCommitSha || !(Date.parse(auth.expiresAt) > now.getTime())) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Implementation attempt no longer has current run authorization');
		}
		assertTaskPlanHash(plan, run.taskPlanHash);
		const task = plan.tasks.find(entry => entry.taskId === taskId);
		if (!task) throw new SdlcError('INVALID_INPUT', 'Implementation attempt owner is not in the frozen plan');
		const local = request.phase === 'task';
		const selected = !local && plan.schemaVersion === '2.0.0'
			? store.quality.listRevisionSelections(runId).find(entry => entry.taskId === taskId) : undefined;
		const accepted = plan.schemaVersion === '2.0.0'
			? selected && store.quality.getTaskRevision(runId, taskId, selected.executionRevision)?.status === 'completed'
			: task.status === 'completed';
		const validPhase = local ? run.state === 'EXECUTING_IMPLEMENTATION' && task.status === 'in_progress' :
			(run.state === 'ESCALATED' || run.state === 'BLOCKED') && accepted;
		if (!validPhase) throw new SdlcError('OPERATION_NOT_PERMITTED', 'Implementation attempt does not match the task lifecycle');
		const totals = repairTotals(store, runId, local ? taskId : undefined);
		const debited = !local || totals.attempts > 0;
		const limit = local ? task.maxAutonomousRepairs ?? 2 : auth.maxSemanticRepairs;
		if (debited && totals.debits >= limit) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Implementation repair budget exhausted', { runId, taskId, phase: request.phase, limit });
		}
		store.database.prepare(`
			INSERT INTO implementation_attempts (run_id, attempt_id, task_id, phase, charged, input_json, claimed_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)
		`).run(runId, attemptId, taskId, request.phase, Number(debited), key, now.toISOString());
		return { disposition: 'claimed' as const, debited };
	});
}
