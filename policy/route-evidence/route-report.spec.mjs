import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parseArguments } from '../../cli/arguments.ts';
import { compareReliabilityCommand } from '../../cli/commands/maintenance.ts';
import { archiveRoot, liveRunRoot } from '../../persistence/run-paths.ts';
import { RuntimeStore } from '../../persistence/runtime-store.ts';
import { withSegmentFixture } from '../../testing/governor-segment-fixture.mjs';
import { verificationAttempt } from '../../testing/reliability-fixtures.ts';
import { buildRouteReport } from './route-report.ts';

const time = '2026-01-01T00:00:00.000Z';

function tempRoot(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-route-report-'));
	t.after(() => fs.rmSync(root, { force: true, recursive: true }));
	return root;
}

function runtime(root, runId, { state = 'BLOCKED', revision = 1, archived = false, operations = [], pending = null } = {}) {
	const dir = path.join(archived ? archiveRoot(root) : liveRunRoot(root), runId);
	fs.mkdirSync(dir, { recursive: true });
	const databasePath = path.join(dir, 'runtime.sqlite');
	new RuntimeStore(databasePath).close();
	const db = new DatabaseSync(databasePath);
	try {
		db.prepare(`INSERT INTO runs (run_id, thread_id, runtime_revision, projection_revision, state,
			state_hash, state_json, semantic_repairs_count, created_at, updated_at)
			VALUES (?, 'thread', ?, ?, ?, 'hash', ?, 0, ?, ?)`)
			.run(runId, revision, revision, state, JSON.stringify({ runId, state }), time, time);
		if (!operations.length && !pending) return dir;
		db.prepare(`INSERT INTO task_plans (run_id, plan_policy_hash, base_commit_sha, integration_order_json, is_parallel, created_at)
			VALUES (?, 'policy', ?, '["task"]', 0, ?)`).run(runId, 'a'.repeat(40), time);
		db.prepare(`INSERT INTO run_authorizations (
			run_id, approved_spec_hash, approved_plan_policy_hash, repository_id, base_commit_sha,
			allowed_packages_json, allowed_path_prefixes_json, allowed_operations_json, max_semantic_repairs,
			model_usage_profile, expires_at, approved_at, approval_method, created_at
			) VALUES (?, 'approved', 'policy', 'sdlc', ?, '[]', '[]', '[]', 2, 'default', ?, ?, 'operator', ?)`)
			.run(runId, 'a'.repeat(40), time, time, time);
		db.prepare(`INSERT INTO dag_tasks (
			task_id, run_id, title, target_package, path_prefixes_json, depends_on_json,
			status, integration_order, worktree_subdir, base_commit_sha
			) VALUES ('task', ?, 'Task', '.', '[]', '[]', 'failed', 0, 'worktrees/task', ?)`).run(runId, 'a'.repeat(40));
		for (const { id, outcome, route = null } of operations) {
			db.prepare(`INSERT INTO model_operations (
				operation_id, run_id, synthetic, status, usage_record_ids_json, created_at, updated_at,
				task_id, role_id, route_id, provider, model_id
				) VALUES (?, ?, 0, ?, '[]', ?, ?, 'task', 'implementer', ?, ?, ?)`)
				.run(id, runId, outcome, time, time, route, route && 'openai', route && 'model-a');
		}
		if (pending) db.prepare(`INSERT INTO diagnostics (diagnostic_id, run_id, task_id, kind, payload_json, created_at)
			VALUES (?, ?, 'task', 'route.operation', ?, ?)`).run(pending, runId, JSON.stringify({
				schemaVersion: '1.0.0', operationId: pending, taskId: 'task',
				engineAttempt: 1, phase: 'implementation', entry: 'minimal-executor',
			}), time);
		return dir;
	} finally {
		db.close();
	}
}

test('reports denied, interrupted, unknown, and mixed routes without ranking them', t => {
	const root = tempRoot(t);
	const blocked = '2026-01-01-blocked';
	const mixed = '2026-01-01-mixed';
	runtime(root, blocked);
	const dir = runtime(root, mixed, { state: 'FAILED', archived: true, pending: 'not-yet-observed', operations: [
		{ id: 'api', outcome: 'succeeded', route: 'api-a' },
		{ id: 'failed-api', outcome: 'failed' },
	] });
	const ledger = withSegmentFixture({
		runId: mixed, policyVersion: '1.1.0', pricingVersion: '1.0.0', createdAt: time,
		runDeadlineAt: '2026-01-01T01:00:00Z', operations: {}, attempts: [], reservations: [],
	}, {
		interrupted: { dispatched: true, closed: true, usage: { kind: 'missing' } },
	});
	ledger.implementation.segments.interrupted.reason = 'interrupted';
	ledger.implementation.denials['blocked-op'] = {
		inputDigest: 'a'.repeat(64), lastAtMs: Date.parse(time), reason: 'segment-busy', count: 1, terminal: false,
	};
	fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify(ledger));
	const report = compareReliabilityCommand(parseArguments(['reliability', 'routes', '--run', `${mixed},${blocked}`]), { rootDir: root });
	assert.equal(report.schemaVersion, '2.0.0');
	assert.equal(Object.hasOwn(report, 'preferredRoute'), false);
	assert.equal(report.evidence.runs, 2);
	assert.equal(report.evidence.attempts, 5);
	const archived = report.runs.find(run => run.runId === mixed);
	assert.equal(archived.source, 'archive');
	assert.equal(archived.intent, 'codex');
	assert.equal(archived.bucket, 'mixed');
	assert.equal(archived.operations.find(row => row.outcome === 'interrupted').holdMicrousd, 100);
	assert.equal(archived.operations.find(row => row.outcome === 'denied:segment-busy').execution, 'not-started');
	assert.equal(archived.operations.find(row => row.outcome === 'failed').observed, null);
	assert.equal(archived.operations.find(row => row.outcome === 'requested').engineAttempt, 1);
	assert.equal(report.match.status, 'UNVERIFIED');
});

test('selects one verified live/archive revision and surfaces conflicts and unreadable ledgers', t => {
	const root = tempRoot(t);
	const runId = '2026-01-01-overlap';
	const archived = runtime(root, runId, { archived: true });
	const live = runtime(root, runId, { revision: 2 });
	fs.writeFileSync(path.join(live, 'ledger.json'), 'invalid');
	let report = buildRouteReport({ rootDir: root });
	assert.deepEqual(report.runs.map(run => [run.source, run.revision]), [['live', 2]]);
	assert.deepEqual(report.evidence.gaps.map(gap => gap.code), ['UNREADABLE_LEDGER']);
	const db = new DatabaseSync(path.join(archived, 'runtime.sqlite'));
	db.exec(`UPDATE runs SET runtime_revision = 2, state = 'FAILED'`);
	db.close();
	report = buildRouteReport({ rootDir: root });
	assert.equal(report.runs.length, 0);
	assert.deepEqual(report.evidence.gaps.map(gap => gap.code), ['CONFLICTING_SNAPSHOT']);
	assert.deepEqual(buildRouteReport({ rootDir: root, runIds: [] }).evidence.gaps, []);
	assert.throws(() => buildRouteReport({ rootDir: root, runIds: [''] }), /runId/);
});

test('uses late governor settlement once across live and archived copies', t => {
	const root = tempRoot(t);
	const runId = '2026-01-01-late-settlement';
	const archived = runtime(root, runId, { archived: true });
	runtime(root, runId);
	const ledger = {
		runId, policyVersion: '1.1.0', pricingVersion: '1.0.0', createdAt: time,
		runDeadlineAt: '2026-01-01T01:00:00Z', operations: {}, attempts: [], reservations: [],
	};
	const snapshot = withSegmentFixture(ledger, {
		segment: { dispatched: true, closed: true, hold: true, usage: { kind: 'missing' } },
	});
	fs.writeFileSync(path.join(archived, 'ledger.json'), JSON.stringify(snapshot));
	const usage = { kind: 'complete', inputTokens: 7, outputTokens: 3, estimateMicrousd: 23 };
	const authoritative = withSegmentFixture(ledger, {
		segment: { dispatched: true, closed: true, usage },
	});
	const governorRuns = path.join(root, 'tools/.model-usage/runs');
	fs.mkdirSync(governorRuns, { recursive: true });
	fs.writeFileSync(path.join(governorRuns, `${runId}.json`), JSON.stringify(authoritative));

	for (const source of ['live', 'archive']) {
		if (source === 'archive') fs.renameSync(path.join(liveRunRoot(root), runId), path.join(root, 'removed-live'));
		const report = buildRouteReport({ rootDir: root, runIds: [runId] });
		assert.equal(report.runs[0].source, source);
		assert.deepEqual(report.evidence.gaps, []);
		assert.equal(report.evidence.attempts, 1);
		assert.equal(report.runs[0].operations[0].estimateMicrousd, 23);
		assert.equal(report.runs[0].operations[0].holdMicrousd, null);
		assert.equal(report.runs[0].operations[0].apiCalls, null);
	}
});

test('keeps the first failed verification when a repair passes and flags changed obligations', t => {
	const root = tempRoot(t);
	const ids = ['2026-01-01-first', '2026-01-01-second'];
	for (const [index, runId] of ids.entries()) {
		const dir = runtime(root, runId, { state: 'READY_FOR_GIT_APPROVAL', operations: [
			{ id: 'api', outcome: 'succeeded', route: 'api-a' },
		] });
		const db = new DatabaseSync(path.join(dir, 'runtime.sqlite'));
		db.exec(`UPDATE dag_tasks SET status = 'completed', repair_count = 1`);
		db.prepare(`INSERT INTO events (event_id, run_id, runtime_revision, event_type, event_json, created_at)
			VALUES ('ready', ?, 1, 'RUN_READY_FOR_GIT_APPROVAL', '{}', ?)`).run(runId, time);
		const insertDiagnostic = db.prepare(`INSERT INTO diagnostics (diagnostic_id, run_id, task_id, kind, payload_json, created_at)
			VALUES (?, ?, 'task', ?, ?, ?)`);
		insertDiagnostic.run(`route-intent:${runId}`, runId, 'route.intent', JSON.stringify({
			schemaVersion: '1.0.0', pinMode: 'unpinned', obligationsPresent: true,
			obligationsDigest: String(index).repeat(64),
		}), time);
		for (const [attempt, status] of [[1, 'failed'], [2, 'passed']]) {
			insertDiagnostic.run(`verification-${attempt}`, runId, 'reliability.verification-attempt', JSON.stringify({
				...verificationAttempt('task', attempt, status), runId,
			}), time);
		}
		db.close();
	}
	const report = buildRouteReport({ rootDir: root, runIds: ids });
	assert.deepEqual(report.intentToRun[0].firstAcceptance, { numerator: 0, denominator: 2, missing: 0 });
	assert.deepEqual(report.intentToRun[0].eventualAcceptance, { numerator: 2, denominator: 2, missing: 0 });
	assert.equal(report.match.status, 'DIFFERENT');
	assert.ok(report.match.differences.includes('obligations'));
});
