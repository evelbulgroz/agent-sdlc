import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadRunLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { z } from 'zod';
import { listRunDatabases } from '../../persistence/run-paths.ts';
import { resolveGovernorLedger } from '../../persistence/run-governor-paths.ts';
import { readRunDiscard } from '../../persistence/run-discard-record.ts';
import { STORE_SCHEMA_VERSION, sha256, validateRunId } from '../contracts.ts';
import { readRuntimeEvidence, summaryFromRuntimeEvidence } from '../reliability/run-evidence.ts';
import { projectRouteObservations, routeOperationIntent, routeOperationNondispatch } from './route-observations.ts';

type RunSource = ReturnType<typeof listRunDatabases>[number];

const runRow = z.object({
	run_id: z.string(), state: z.string(), state_hash: z.string(), state_json: z.string(),
	runtime_revision: z.number().int().nonnegative(), created_at: z.string(), updated_at: z.string(),
	semantic_repairs_count: z.number().int().nonnegative(),
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
const stateDoc = z.object({
	runId: z.string(),
	approvedSpecHash: hash.nullish(),
	taskPlanHash: hash.nullish(),
	workflowHash: hash.nullish(),
	roleHash: hash.nullish(),
	evaluatorSetHash: hash.nullish(),
});
const engineIntent = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	pinMode: z.enum(['unpinned', 'pinned']),
	routeId: z.string().min(1).optional(),
	transport: z.enum(['api-call', 'cli-segment']).optional(),
	obligationsPresent: z.boolean(),
	obligationsDigest: hash.nullable(),
}).refine(intent => intent.obligationsPresent === (intent.obligationsDigest !== null) &&
	(intent.pinMode === 'pinned' ? !!intent.routeId && !!intent.transport :
		intent.routeId === undefined && intent.transport === undefined));

function readSnapshot(source: RunSource) {
	const db = new DatabaseSync(source.databasePath, { readOnly: true });
	try {
		db.exec('BEGIN');
		const version = z.object({ version: z.number().nullable() }).parse(
			db.prepare('SELECT max(version) AS version FROM schema_migrations').get());
		if ((version.version ?? 0) > STORE_SCHEMA_VERSION) throw new Error('Unsupported runtime schema');
		const row = runRow.parse(db.prepare('SELECT * FROM runs WHERE run_id = ?').get(source.runId));
		const state = stateDoc.parse(JSON.parse(row.state_json));
		if (state.runId !== source.runId) throw new Error('Runtime run ID mismatch');
		const plan = db.prepare(`SELECT base_commit_sha, plan_policy_hash, task_manifest_hash, slices_json,
			integration_order_json, is_parallel FROM task_plans WHERE run_id = ?`).get(source.runId);
		const approval = z.object({ base_commit_sha: gitSha }).nullish().parse(
			db.prepare('SELECT base_commit_sha FROM run_authorizations WHERE run_id = ?').get(source.runId));
		const tasks = db.prepare(`SELECT task_id, title, target_package, path_prefixes_json, depends_on_json,
			manifest_metadata_json FROM dag_tasks WHERE run_id = ? ORDER BY integration_order, task_id`).all(source.runId);
		const parents = db.prepare(`SELECT task_id, parent_tree_sha FROM dag_tasks
			WHERE run_id = ? ORDER BY integration_order, task_id`).all(source.runId);
		const intentRow = db.prepare('SELECT payload_json FROM diagnostics WHERE diagnostic_id = ? AND run_id = ?')
			.get(`route-intent:${source.runId}`, source.runId);
		const intent = typeof intentRow?.payload_json === 'string' ? engineIntent.parse(JSON.parse(intentRow.payload_json)) : null;
		const routeDiagnostics = z.array(z.object({ kind: z.string(), payload_json: z.string(), created_at: z.string() })).parse(
			db.prepare(`SELECT kind, payload_json, created_at FROM diagnostics WHERE run_id = ?
				AND kind IN ('route.operation', 'route.nondispatch')
				ORDER BY diagnostic_id`).all(source.runId)
		);
		const denied = new Set(routeDiagnostics.filter(entry => entry.kind === 'route.nondispatch')
			.map(entry => routeOperationNondispatch.parse(JSON.parse(entry.payload_json)).operationId));
		const operationIntents = routeDiagnostics.filter(entry => entry.kind === 'route.operation').map(entry => {
			const intent = routeOperationIntent.parse(JSON.parse(entry.payload_json));
			return { ...intent, requestedAt: entry.created_at, denied: denied.has(intent.operationId) };
		});
		const ready = db.prepare(`SELECT 1 FROM events WHERE run_id = ?
			AND event_type IN ('RUN_READY_FOR_GIT_APPROVAL', 'RUN_COMPLETED') LIMIT 1`).get(source.runId);
		const qa = db.prepare(`SELECT json_extract(event_json, '$.payload.status') AS status
			FROM events WHERE run_id = ? AND event_type IN ('QA_CRITIC_COMPLETED', 'QA_CRITIC_FAILED')
			ORDER BY runtime_revision DESC LIMIT 1`).get(source.runId);
		const qaStatus = typeof qa?.status === 'string' && ['PASS', 'FAIL', 'ADVISORY'].includes(qa.status) ? qa.status : null;
		const intervention = db.prepare(`SELECT count(*) AS total FROM interrupts
			WHERE run_id = ? AND response_recorded_at IS NOT NULL`).get(source.runId);
		const summary = plan && approval ? readRuntimeEvidence(source.databasePath, db) : null;
		const fingerprints = {
			baseCommit: approval?.base_commit_sha ?? null,
			approvedSpec: state.approvedSpecHash ?? null,
			obligations: intent ? intent.obligationsDigest ?? 'absent' : null,
			semanticPlan: plan && tasks.length ? sha256({ plan, tasks }) : null,
			candidateInputs: parents.length && parents.every(parent => gitSha.safeParse(parent.parent_tree_sha).success)
				? sha256(parents) : null,
			workflow: state.workflowHash ?? null,
			reviewerPolicy: state.roleHash ?? null,
			checkPolicy: state.evaluatorSetHash ?? null,
		};
		return {
			source, row, fingerprints, intent, operationIntents,
			authorizationPlanHash: state.taskPlanHash ?? null,
			interventions: typeof intervention?.total === 'number' ? intervention.total : null,
			ready: Boolean(ready), qaStatus, summary,
			evidenceHash: sha256({ row, fingerprints, intent, operationIntents, ready: Boolean(ready), qaStatus, intervention, summary }),
		};
	} finally {
		db.close();
	}
}

type Gap = { runId: string; source: 'live' | 'archive' | 'governor' | 'selection'; code: string };

function readLedger(rootDir: string, snapshot: ReturnType<typeof readSnapshot>, gaps: Gap[]) {
	const { runId, runDir } = snapshot.source;
	try {
		const authoritative = resolveGovernorLedger(rootDir, runId);
		if (authoritative) return loadRunLedger(authoritative, runId);
		const ledgerPath = path.join(runDir, 'ledger.json');
		const stat = fs.lstatSync(ledgerPath);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe ledger path');
		return loadRunLedger(ledgerPath, runId);
	} catch (error) {
		const missing = error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
		gaps.push({ runId, source: 'governor', code: missing ? 'MISSING_LEDGER' : 'UNREADABLE_LEDGER' });
		return null;
	}
}

function loadRun(
	rootDir: string, runId: string, sources: readonly RunSource[], gaps: Gap[],
) {
	const readable = sources.flatMap(source => {
		try {
			return [readSnapshot(source)];
		} catch {
			gaps.push({ runId, source: source.archived ? 'archive' : 'live', code: 'UNREADABLE_SNAPSHOT' });
			return [];
		}
	}).sort((a, b) => b.row.runtime_revision - a.row.runtime_revision || Number(a.source.archived) - Number(b.source.archived));
	const [snapshot, overlap] = readable;
	if (!snapshot) {
		if (sources.length === 0) gaps.push({ runId, source: 'selection', code: 'MISSING_RUN' });
		return null;
	}
	if (overlap && snapshot.row.runtime_revision === overlap.row.runtime_revision && snapshot.evidenceHash !== overlap.evidenceHash) {
		gaps.push({ runId, source: 'archive', code: 'CONFLICTING_SNAPSHOT' });
		return null;
	}
	const ledger = readLedger(rootDir, snapshot, gaps);
	const summary = snapshot.summary && summaryFromRuntimeEvidence(snapshot.summary);
	const operations = projectRouteObservations(snapshot.summary?.operations ?? [], ledger, snapshot.operationIntents);
	let discarded: boolean | null = null;
	try {
		discarded = Boolean(readRunDiscard(rootDir, runId));
	} catch {
		gaps.push({ runId, source: snapshot.source.archived ? 'archive' : 'live', code: 'UNREADABLE_DISCARD' });
	}
	return {
		runId,
		source: snapshot.source.archived ? 'archive' as const : 'live' as const,
		state: snapshot.row.state,
		revision: snapshot.row.runtime_revision,
		createdAt: snapshot.row.created_at,
		ready: snapshot.ready,
		discarded,
		qa: snapshot.qaStatus,
		semanticRepairs: snapshot.row.semantic_repairs_count,
		intent: ledger?.implementation?.binding.routeId ?? snapshot.intent?.routeId ?? snapshot.intent?.pinMode ?? 'unknown',
		fingerprints: snapshot.fingerprints,
		authorizationPlanHash: snapshot.authorizationPlanHash,
		interventions: snapshot.interventions,
		tasks: summary?.tasks ?? [],
		canonicalPreflight: snapshot.summary?.preflight?.canonical === true
			? snapshot.summary.preflight.status ?? null : null,
		operations,
	};
}

export function readRouteRuns(rootDir: string, runIds: readonly string[] | null) {
	const selected = runIds?.map(validateRunId);
	const sources = listRunDatabases(rootDir, { includeOverlaps: true });
	const byId = new Map<string, RunSource[]>();
	for (const source of sources) {
		try { validateRunId(source.runId); } catch { continue; }
		const entries = byId.get(source.runId) ?? [];
		entries.push(source);
		byId.set(source.runId, entries);
	}
	const gaps: Gap[] = [];
	const runs = [...new Set(selected ?? byId.keys())].flatMap(runId => {
		const run = loadRun(rootDir, runId, byId.get(runId) ?? [], gaps);
		return run ? [run] : [];
	}).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
	return { runs, gaps };
}
