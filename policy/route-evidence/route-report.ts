import { canonicalJson } from '../contracts.ts';
import type { RouteObservation } from './route-observations.ts';
import { readRouteRuns } from './route-run-reader.ts';

const TERMINAL_RUN_STATES = new Set([
	'DONE', 'READY_FOR_GIT_APPROVAL', 'FAILED', 'BLOCKED', 'ESCALATED', 'BUDGET_EXHAUSTED', 'CANCELLED',
]);
const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'blocked', 'cancelled']);
type Run = ReturnType<typeof readRouteRuns>['runs'][number];

function countMetric(items: readonly (boolean | null)[]) {
	return {
		numerator: items.filter(item => item === true).length,
		denominator: items.filter(item => item !== null).length,
		missing: items.filter(item => item === null).length,
	};
}

function sumMetric(items: readonly (number | null)[]) {
	const known = items.filter(item => item !== null);
	return {
		total: known.length ? known.reduce((sum, item) => sum + item, 0) : null,
		measured: known.length, missing: items.length - known.length,
	};
}

function observedKey(row: RouteObservation) {
	const route = row.observed;
	return route ? canonicalJson([route.transport, route.routeId, route.model, route.modelRevision]) : 'unknown';
}

function executionBucket(rows: readonly RouteObservation[]) {
	const keys = [...new Set(rows.filter(row => row.execution !== 'not-started').map(observedKey))].sort();
	const known = keys.filter(key => key !== 'unknown');
	return {
		bucket: known.length > 1 ? 'mixed' : keys.includes('unknown') ? 'unknown' : known[0] ?? 'not-started',
		observed: known,
	};
}

function grouped<T, R>(items: readonly T[], key: (value: T) => string, summarize: (items: T[]) => R) {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const name = key(item);
		const group = groups.get(name) ?? [];
		group.push(item);
		groups.set(name, group);
	}
	return [...groups].sort(([a], [b]) => a.localeCompare(b))
		.map(([cohort, group]) => ({ cohort, ...summarize(group) }));
}

function taskOutcomes(run: Run) {
	return run.tasks.map(task => {
		const operations = run.operations.filter(op => op.taskId === task.taskId);
		const started = operations.some(op => op.execution === 'started');
		const first = task.verificationAttempts.filter(verification => verification.attempt === 1);
		const firstVerification = started && first.length ? first.every(attempt => attempt.status === 'passed') : null;
		const eventualAcceptance = started && TERMINAL_TASK_STATES.has(task.status.toLowerCase())
			? task.status.toLowerCase() === 'completed' : null;
		const executed = operations.filter(op => op.execution === 'started');
		const attemptIds = new Set(executed.map(op => op.engineAttemptId));
		const firstAcceptance = firstVerification === false ? false :
			eventualAcceptance === true && !task.repairInvoked && firstVerification === true &&
			attemptIds.size === 1 && !attemptIds.has(null) &&
			executed.every(op => op.engineAttempt === 1 && op.entry === 'minimal-executor') ? true : null;
		return {
			taskId: task.taskId,
			status: task.status,
			...executionBucket(operations),
			firstVerification, firstAcceptance, eventualAcceptance,
		};
	});
}

function matchedComparison(
	runs: readonly Run[], selected: readonly string[] | null,
	gaps: ReturnType<typeof readRouteRuns>['gaps'],
) {
	if (!selected || new Set(selected).size < 2) return null;
	const first = runs[0];
	const missingRuns = [...new Set(selected.filter(id => !runs.some(run => run.runId === id)))];
	const fields = first ? Object.keys(first.fingerprints) as Array<keyof Run['fingerprints']> : [];
	const differences = fields.filter(field => {
		const known = runs.map(run => run.fingerprints[field]).filter(value => value !== null);
		return new Set(known).size > 1;
	});
	const unknown = fields.filter(field => runs.some(run => run.fingerprints[field] === null));
	const unverifiedSnapshots = [...new Set(gaps.filter(gap => gap.code === 'UNREADABLE_SNAPSHOT').map(gap => gap.runId))];
	const securityHashes = new Set(runs.map(run => run.authorizationPlanHash));
	return {
		schemaVersion: '1.0.0',
		status: differences.length ? 'DIFFERENT' :
			unknown.length || missingRuns.length || unverifiedSnapshots.length ? 'UNVERIFIED' : 'MATCHED_INPUTS',
		differences, unknown, missingRuns, unverifiedSnapshots,
		authorizationPlanHashParity: securityHashes.has(null) || missingRuns.length ? 'unknown' :
			securityHashes.size === 1 ? 'same' : 'different',
		runOrder: runs.map(run => ({ runId: run.runId, interventions: run.interventions })),
	};
}

function modelComparisons(operations: readonly RouteObservation[]) {
	const known = operations.flatMap(row => row.observed?.model ? [row.observed] : []);
	const sameModel = grouped(known, route => route.model ?? '', group => {
		const revisions = [...new Set(group.map(route => route.modelRevision))];
		return {
			transports: [...new Set(group.map(route => route.transport))].sort(),
			revisionParity: revisions.includes(null) ? 'unknown' : revisions.length === 1 ? 'verified' : 'different',
		};
	}).filter(group => group.transports.length > 1);
	return {
		sameModel, crossModel: [...new Set(known.map(route => route.model))].sort(),
		unknownModel: operations.length - known.length,
	};
}

export function buildRouteReport({ rootDir, runIds = null }: { rootDir: string; runIds?: readonly string[] | null }) {
	const { runs, gaps } = readRouteRuns(rootDir, runIds);
	const projected = runs.map(run => {
		const tasks = taskOutcomes(run);
		const accepted = TERMINAL_RUN_STATES.has(run.state) ? run.ready : null;
		const firstAcceptance = tasks.some(task => task.firstAcceptance === false) ? false :
			accepted === true && tasks.length > 0 && run.semanticRepairs === 0 &&
			tasks.every(task => task.firstAcceptance === true) ? true : null;
		return {
			...run,
			...executionBucket(run.operations),
			accepted, firstAcceptance,
			tasks,
		};
	});
	const operations = projected.flatMap(run => run.operations);
	const tasks = projected.flatMap(run => run.tasks);
	const summarizeRuns = (group: typeof projected) => ({
		runs: group.length,
		firstAcceptance: countMetric(group.map(run => run.firstAcceptance)),
		eventualAcceptance: countMetric(group.map(run => run.accepted)),
	});
	return {
		schemaVersion: '2.0.0',
		status: projected.length ? (gaps.length ? 'INCOMPLETE' : 'OBSERVATIONAL') : 'INSUFFICIENT_EVIDENCE',
		scope: 'Observational stored runs; model, revision, evidence gates and operator intervention can differ.',
		evidence: { runs: projected.length, tasks: tasks.length, attempts: operations.length, gaps },
		intentToRun: grouped(projected, item => item.intent, summarizeRuns),
		models: modelComparisons(operations),
		execution: {
			runs: grouped(projected, item => item.bucket, summarizeRuns),
			tasks: grouped(tasks, item => item.bucket, group => ({
				tasks: group.length,
				firstVerification: countMetric(group.map(task => task.firstVerification)),
				firstAcceptance: countMetric(group.map(task => task.firstAcceptance)),
				eventualAcceptance: countMetric(group.map(task => task.eventualAcceptance)),
			})),
			attempts: grouped(operations, observedKey, group => ({
				attempts: group.length,
				started: countMetric(group.map(item => item.execution === 'unknown' ? null : item.execution === 'started')),
				outcomes: grouped(group, item => item.outcome, items => ({ count: items.length })),
				elapsedMs: sumMetric(group.map(item => item.elapsedMs)),
				inputTokens: sumMetric(group.map(item => item.inputTokens)),
				outputTokens: sumMetric(group.map(item => item.outputTokens)),
				estimatesMicrousd: sumMetric(group.map(item => item.estimateMicrousd)),
				activeExposureMicrousd: sumMetric(group.map(item => item.activeExposureMicrousd)),
				holdMicrousd: sumMetric(group.map(item => item.holdMicrousd)),
				physicalApiCalls: sumMetric(group.map(item => item.apiCalls)),
				cliSegments: group.filter(item => item.kind === 'cli-segment').length,
			})),
		},
		match: matchedComparison(runs, runIds, gaps),
		runs: projected,
	};
}
