import fs from 'node:fs';
import { withPinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { assertPinnedSnapshotFiles, writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { pinnedPreflightPlan } from './pinned-preflight-plan.ts';
import { evaluatePinnedPreflightCoverage } from './pinned-preflight-source.ts';
import { bindPinnedCanonicalPreflight, confirmPinnedCanonicalPreflight } from './pinned-canonical-preflight.ts';
import { executePinnedHostPreflight, hostPreflightActive } from './pinned-host-preflight.ts';
import { recordUnusable } from './pinned-preflight-cause.ts';
import { readPinnedQaForPreflight } from './pinned-slice-qa.ts';
import { initializeTaskQualityBudget } from './task-quality-budget.ts';

const commandResult = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

function deny(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned preflight qualification cannot proceed', { reason });
}

/** Host mode runs one candidate pass. Sandbox mode runs qualification, then the canonical pass. */
export function pinnedCandidatePasses(hostMode: boolean): readonly ['candidate'] | readonly ['qualification', 'canonical'] {
	return hostMode ? ['candidate'] : ['qualification', 'canonical'];
}

export async function executePinnedPreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	if (pinnedCandidatePasses(hostPreflightActive(runtime, snapshot))[0] === 'candidate') return executePinnedHostPreflight(runtime, snapshot);
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const runner = port?.preflightRunner;
	const store = runtime.runtimeStore;
	const syntheticQa = port?.qaGovernor?.synthetic === true;
	const governedQa = port?.governedQa !== undefined;
	if (!(store instanceof RuntimeStore) || !port || typeof runner !== 'function' || syntheticQa === governedQa) {
		return deny('PINNED_PREFLIGHT_QUALIFICATION_RUNNER_REQUIRED');
	}
	if (snapshot.preflightBindingArtifact) return confirmPinnedCanonicalPreflight(runtime, snapshot);
	const { signal } = port;
	const { runId, runtimeRevision } = snapshot;
	const { quality } = store;
	const stateHash = sha256(snapshot);
	const read = () => {
		const { context, link, synthetic, governorProofHash } = readPinnedQaForPreflight(runtime, snapshot, signal);
		const plan = pinnedPreflightPlan(runtime, snapshot, context);
		if (sha256(plan) !== link.preflightPlanHash) return deny('PINNED_PREFLIGHT_PLAN_CHANGED');
		if (!('maxOutputBytes' in plan)) return deny('PINNED_PREFLIGHT_PLAN_UNAVAILABLE');
		return { context, link, plan, synthetic, governorProofHash };
	};
	const { context, link, plan, synthetic, governorProofHash } = read();
	const { binding } = context.closure;
	const operationId = `pinned-preflight-execution-${context.closure.registryId}`;
	const coverage = () => evaluatePinnedPreflightCoverage(runtime, snapshot, context, plan.paths, plan.allowedPathPrefixes);
	const evidence = coverage();
	const basis = {
		kind: 'pinned-preflight-qualification', synthetic, ...(governorProofHash ? { governorProofHash } : {}), stateHash,
		qaOutcomeHash: link.qaOutcomeHash, preflightPlanHash: link.preflightPlanHash,
		qualityCheckpointBindingHash: sha256(binding), qualityCheckpointTreeSha: binding.treeSha,
		coverageHash: sha256(evidence),
	};
	const payloadFor = (status: 'PASS' | 'FAIL') => ({ ...basis, status });
	const admissionKey = `${operationId}-admission`;
	const admissionFor = (timeoutMs: number) => ({ ...basis, kind: 'pinned-preflight-admission', timeoutMs });
	const durable = () => {
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) {
			return deny('PINNED_PREFLIGHT_DURABLE_STORE_REQUIRED');
		}
	};
	durable();
	const timeoutMs = store.transaction(() => {
		read();
		const ledger = initializeTaskQualityBudget(quality, runId, context.plan.qualityPolicyHash, context.policy);
		const existing = ledger.reservations.find(item => item.operationId === operationId);
		const events = store.listEvents(runId);
		const admissions = events.filter(event => event.causalId === admissionKey);
		const outcomes = events.filter(event => event.causalId === operationId);
		if (existing || outcomes.length || admissions.length) {
			const [admission] = admissions;
			const [event] = outcomes;
			const pass = event?.payload.status === 'PASS';
			const timeout = z.number().int().positive().max(30_000).safeParse(admission?.payload.timeoutMs);
			if (admissions.length !== 1 || admission.runtimeRevision !== runtimeRevision ||
				admission.eventType !== 'TOOL_EXECUTION_REQUESTED' || !timeout.success ||
				admission.inputHash !== sha256(admission.payload) || sha256(admission.payload) !== sha256(admissionFor(timeout.data)) ||
				outcomes.length !== 1 || event.runtimeRevision !== runtimeRevision || event.eventType !== 'TOOL_EXECUTION_COMPLETED' ||
				event.inputHash !== sha256(event.payload) || sha256(event.payload) !== sha256(payloadFor(pass ? 'PASS' : 'FAIL')) ||
				!existing || existing.checkpointId !== context.closure.registryId || existing.candidateRevision !== binding.candidateRevision ||
				(pass ? existing.status !== 'consumed' || !evidence.pass :
					!['consumed', 'interrupted'].includes(existing.status))) return deny('PINNED_PREFLIGHT_RECOVERY_REQUIRED');
			return 0;
		}
		if (!evidence.pass) return deny('PINNED_PREFLIGHT_COVERAGE_NOT_PROVEN');
		const remaining = Math.min(30_000, plan.deadlineAtMs - runtime.now().getTime(),
			context.policy.execution.maxTotalDurationMs - ledger.counters.executionDurationMs);
		if (remaining <= 0) throw new SdlcError('BUDGET_EXHAUSTED', 'Pinned preflight duration exhausted');
		quality.reserveBudget(runId, { operationId, kind: 'execution', checkpointId: context.closure.registryId,
			candidateRevision: binding.candidateRevision, status: 'reserved' });
		const payload = admissionFor(remaining);
		store.appendEvent(createEvent({ eventType: 'TOOL_EXECUTION_REQUESTED', runId, runtimeRevision,
			causalId: admissionKey, input: payload, payload, now: runtime.now() }));
		return remaining;
	});
	const qualified = () => {
		const [event] = store.listEvents(runId).filter(item => item.causalId === operationId);
		if (event?.payload.status !== 'PASS') return { snapshot };
		return bindPinnedCanonicalPreflight(runtime, snapshot);
	};
	if (!timeoutMs) return qualified();
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const started = performance.now();
	const elapsed = () => Math.ceil(performance.now() - started);
	let status: 'PASS' | 'FAIL' = 'FAIL';
	let settled: 'consumed' | 'interrupted' = 'interrupted';
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-preflight-'));
	try {
		const files = writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, binding.treeSha, directory, plan.secretPaths, bounded);
		const filePaths = new Set(files.map(file => file.path));
		if (plan.paths.some(file => !filePaths.has(file))) return deny('PINNED_PREFLIGHT_SOURCE_INCOMPLETE');
		assertPinnedSnapshotFiles(directory, files, bounded);
		read();
		bounded.throwIfAborted();
		if (elapsed() >= timeoutMs) return deny('PINNED_PREFLIGHT_DEADLINE_EXCEEDED');
		const result = commandResult.safeParse(await withPinnedPreparedMounts(runtime.rootDir, plan.targetPackage ?? '', preparedMounts =>
			runner(Object.freeze({
				argv: plan.argv, snapshotDirectory: directory, readOnlySource: true, maxOutputBytes: plan.maxOutputBytes,
				timeoutMs: Math.max(1, timeoutMs - elapsed()), signal: bounded, ...(preparedMounts ? { preparedMounts } : {}),
			}))));
		assertPinnedSnapshotFiles(directory, files, bounded);
		bounded.throwIfAborted();
		if (result.success && elapsed() <= timeoutMs && Buffer.byteLength(result.data.output) <= plan.maxOutputBytes) {
			settled = 'consumed';
			if (result.data.exitCode === 0) status = 'PASS';
		}
	} catch (error) {
		// Unusable command evidence never grants a passing qualification; the cause is persisted for status.
		recordUnusable(store, runId, operationId, error);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
	const executionDurationMs = elapsed();
	await runtime.onBoundary('pinned-preflight-command-returned', { runId, runtimeRevision });
	durable();
	store.transaction(() => {
		read();
		if (sha256(coverage()) !== basis.coverageHash) return deny('PINNED_PREFLIGHT_COVERAGE_CHANGED');
		quality.chargeBudget(runId, operationId, { executionDurationMs }, settled);
		const payload = payloadFor(status);
		store.appendEvent(createEvent({ eventType: 'TOOL_EXECUTION_COMPLETED',
			runId, runtimeRevision, causalId: operationId, input: payload, payload, now: runtime.now() }));
	});
	return qualified();
}
