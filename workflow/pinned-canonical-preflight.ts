import fs from 'node:fs';
import { withPinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, validatePreflightBinding, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { assertPinnedSnapshotFiles, writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { pinnedPreflightPlan } from './pinned-preflight-plan.ts';
import { evaluatePinnedPreflightCoverage } from './pinned-preflight-source.ts';
import { recordUnusable } from './pinned-preflight-cause.ts';
import { readPinnedQaForPreflight } from './pinned-slice-qa.ts';
import { initializeTaskQualityBudget } from './task-quality-budget.ts';

const commandResult = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

function deny(reason: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned canonical preflight cannot proceed', { reason });
}

function qualificationEvent(store: RuntimeStore, runId: string, registryId: string) {
	const matches = store.listEvents(runId).filter(event => event.causalId === `pinned-preflight-execution-${registryId}`);
	const [event] = matches;
	if (matches.length !== 1 || event.payload.status !== 'PASS' || event.inputHash !== sha256(event.payload)) {
		return deny('PINNED_CANONICAL_PREFLIGHT_UNBOUND');
	}
	return event;
}

export function confirmPinnedCanonicalPreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const store = runtime.runtimeStore;
	const artifact = snapshot.preflightBindingArtifact;
	if (!(store instanceof RuntimeStore) || !port || !artifact) return deny('PINNED_CANONICAL_PREFLIGHT_UNBOUND');
	const { context, link } = readPinnedQaForPreflight(runtime, snapshot, port.signal);
	const plan = pinnedPreflightPlan(runtime, snapshot, context);
	if (sha256(plan) !== link.preflightPlanHash) return deny('PINNED_PREFLIGHT_PLAN_CHANGED');
	const binding = validatePreflightBinding(runtime.artifactStore.readJson(artifact));
	const result = runtime.artifactStore.readJson(binding.preflightResultHash);
	const qualification = qualificationEvent(store, snapshot.runId, context.closure.registryId);
	if (binding.targetTreeSha !== snapshot.targetTreeSha || binding.command !== plan.argv.join(' ') ||
		result.qualificationHash !== sha256(qualification.payload) || result.exitCode !== 0 ||
		result.base !== context.closure.binding.baseCommitSha || typeof result.outputHash !== 'string') {
		return deny('PINNED_CANONICAL_PREFLIGHT_UNBOUND');
	}
	return { snapshot };
}

export async function bindPinnedCanonicalPreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	if (snapshot.preflightBindingArtifact) return confirmPinnedCanonicalPreflight(runtime, snapshot);
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const runner = port?.preflightRunner;
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || !port || typeof runner !== 'function') return deny('PINNED_CANONICAL_PREFLIGHT_RUNNER_REQUIRED');
	const { signal } = port;
	const { runId, runtimeRevision } = snapshot;
	const { quality } = store;
	const stateHash = sha256(snapshot);
	const prepare = () => {
		const { context, link } = readPinnedQaForPreflight(runtime, snapshot, signal);
		const plan = pinnedPreflightPlan(runtime, snapshot, context);
		if (sha256(plan) !== link.preflightPlanHash) return deny('PINNED_PREFLIGHT_PLAN_CHANGED');
		if (!('maxOutputBytes' in plan)) return deny('PINNED_CANONICAL_PREFLIGHT_UNBOUND');
		const qualification = qualificationEvent(store, runId, context.closure.registryId);
		const evidence = evaluatePinnedPreflightCoverage(runtime, snapshot, context, plan.paths, plan.allowedPathPrefixes);
		const { treeSha, baseCommitSha, candidateRevision } = context.closure.binding;
		if (treeSha !== snapshot.targetTreeSha) return deny('PINNED_CANONICAL_PREFLIGHT_UNBOUND');
		return { context, plan, evidence, qualificationHash: sha256(qualification.payload), treeSha, baseCommitSha, candidateRevision };
	};
	const first = prepare();
	const operationId = `pinned-canonical-preflight-${first.context.closure.registryId}`;
	const admissionKey = `${operationId}-admission`;
	const basis = {
		kind: 'pinned-canonical-preflight' as const, stateHash, qualificationHash: first.qualificationHash,
		preflightPlanHash: sha256(first.plan), targetTreeSha: first.treeSha, coverageHash: sha256(first.evidence),
	};
	const payloadFor = (status: 'PASS' | 'FAIL', outputHash: string | null) => ({ ...basis, status, outputHash });
	const admissionFor = (timeoutMs: number) => ({ ...basis, kind: 'pinned-canonical-preflight-admission' as const, timeoutMs });
	const durable = () => {
		const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
		if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return deny('PINNED_PREFLIGHT_DURABLE_STORE_REQUIRED');
	};
	const publish = (outputHash: string) => {
		const current = prepare();
		if (sha256(current.evidence) !== basis.coverageHash || !current.evidence.pass) return deny('PINNED_PREFLIGHT_COVERAGE_CHANGED');
		const [event] = store.listEvents(runId).filter(item => item.causalId === operationId);
		if (!event || sha256(event.payload) !== sha256(payloadFor('PASS', outputHash))) return deny('PINNED_CANONICAL_PREFLIGHT_RECOVERY_REQUIRED');
		const result = {
			status: 'OK', canonical: true, exitCode: 0, base: current.baseCommitSha,
			qualificationHash: current.qualificationHash, outputHash,
		};
		const binding = validatePreflightBinding({
			baseCommitSha: current.baseCommitSha, targetTreeSha: current.treeSha, command: current.plan.argv.join(' '),
			preflightResultHash: runtime.artifactStore.writeJson('preflight-result', result), status: 'OK', canonical: true,
		});
		const artifact = runtime.artifactStore.writeJson('preflight-binding', binding);
		const payload = {
			kind: 'pinned-canonical-preflight', artifact, targetTreeSha: current.treeSha, status: 'OK',
			qualificationHash: current.qualificationHash,
		};
		return { snapshot: runtime.transition(snapshot, {
			to: 'VERIFYING_PREFLIGHT', eventType: 'VERIFICATION_PASSED',
			causalId: `pinned-canonical-binding-${current.context.closure.registryId}`,
			updates: { preflightBindingArtifact: artifact }, payload,
		}) };
	};
	durable();
	const timeoutMs = store.transaction(() => {
		const current = prepare();
		if (sha256(current.evidence) !== basis.coverageHash || current.qualificationHash !== basis.qualificationHash) {
			return deny('PINNED_PREFLIGHT_COVERAGE_CHANGED');
		}
		const ledger = initializeTaskQualityBudget(quality, runId, current.context.plan.qualityPolicyHash, current.context.policy);
		const existing = ledger.reservations.find(item => item.operationId === operationId);
		const events = store.listEvents(runId);
		const admissions = events.filter(event => event.causalId === admissionKey);
		const outcomes = events.filter(event => event.causalId === operationId);
		if (existing || outcomes.length || admissions.length) {
			const [admission] = admissions;
			const [event] = outcomes;
			const pass = event?.payload.status === 'PASS';
			const storedOutput = event?.payload.outputHash;
			const outputHash = typeof storedOutput === 'string' || storedOutput === null ? storedOutput : deny('PINNED_CANONICAL_PREFLIGHT_RECOVERY_REQUIRED');
			const timeout = z.number().int().positive().max(30_000).safeParse(admission?.payload.timeoutMs);
			if (admissions.length !== 1 || admission.runtimeRevision !== runtimeRevision ||
				admission.eventType !== 'TOOL_EXECUTION_REQUESTED' || !timeout.success ||
				admission.inputHash !== sha256(admission.payload) || sha256(admission.payload) !== sha256(admissionFor(timeout.data)) ||
				outcomes.length !== 1 || event.runtimeRevision !== runtimeRevision || event.eventType !== 'TOOL_EXECUTION_COMPLETED' ||
				event.inputHash !== sha256(event.payload) || sha256(event.payload) !== sha256(payloadFor(pass ? 'PASS' : 'FAIL', outputHash)) ||
				(pass && typeof outputHash !== 'string') || !existing || existing.checkpointId !== current.context.closure.registryId ||
				existing.candidateRevision !== current.candidateRevision ||
				(pass ? existing.status !== 'consumed' || !current.evidence.pass : !['consumed', 'interrupted'].includes(existing.status))) {
				return deny('PINNED_CANONICAL_PREFLIGHT_RECOVERY_REQUIRED');
			}
			return 0;
		}
		if (!current.evidence.pass) return deny('PINNED_PREFLIGHT_COVERAGE_NOT_PROVEN');
		const remaining = Math.min(30_000, current.plan.deadlineAtMs - runtime.now().getTime(),
			current.context.policy.execution.maxTotalDurationMs - ledger.counters.executionDurationMs);
		if (remaining <= 0) throw new SdlcError('BUDGET_EXHAUSTED', 'Pinned canonical preflight duration exhausted');
		quality.reserveBudget(runId, { operationId, kind: 'execution', checkpointId: current.context.closure.registryId,
			candidateRevision: current.candidateRevision, status: 'reserved' });
		const payload = admissionFor(remaining);
		store.appendEvent(createEvent({ eventType: 'TOOL_EXECUTION_REQUESTED', runId, runtimeRevision,
			causalId: admissionKey, input: payload, payload, now: runtime.now() }));
		return remaining;
	});
	if (!timeoutMs) {
		const [saved] = store.listEvents(runId).filter(event => event.causalId === operationId);
		if (saved?.payload.status !== 'PASS' || typeof saved.payload.outputHash !== 'string') return { snapshot };
		return publish(saved.payload.outputHash);
	}
	const bounded = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const started = performance.now();
	const elapsed = () => Math.ceil(performance.now() - started);
	let status: 'PASS' | 'FAIL' = 'FAIL';
	let outputHash: string | null = null;
	let settled: 'consumed' | 'interrupted' = 'interrupted';
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-canonical-'));
	try {
		const files = writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, first.treeSha, directory, first.plan.secretPaths, bounded);
		const filePaths = new Set(files.map(file => file.path));
		if (first.plan.paths.some(file => !filePaths.has(file)) || elapsed() >= timeoutMs) throw new Error('pinned canonical preflight unavailable');
		assertPinnedSnapshotFiles(directory, files, bounded);
		bounded.throwIfAborted();
		const result = commandResult.safeParse(await withPinnedPreparedMounts(runtime.rootDir, first.plan.targetPackage ?? '', preparedMounts =>
			runner(Object.freeze({
				argv: first.plan.argv, snapshotDirectory: directory, readOnlySource: true, maxOutputBytes: first.plan.maxOutputBytes,
				timeoutMs: Math.max(1, timeoutMs - elapsed()), signal: bounded, ...(preparedMounts ? { preparedMounts } : {}),
			}))));
		assertPinnedSnapshotFiles(directory, files, bounded);
		bounded.throwIfAborted();
		if (result.success && elapsed() <= timeoutMs && Buffer.byteLength(result.data.output) <= first.plan.maxOutputBytes) {
			settled = 'consumed';
			outputHash = sha256(result.data.output);
			if (result.data.exitCode === 0) status = 'PASS';
		}
	} catch (error) {
		recordUnusable(store, runId, operationId, error);
		status = 'FAIL';
		outputHash = null;
		settled = 'interrupted';
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
	const executionDurationMs = elapsed();
	await runtime.onBoundary('pinned-canonical-preflight-command-returned', { runId, runtimeRevision });
	durable();
	store.transaction(() => {
		const current = prepare();
		if (sha256(current.evidence) !== basis.coverageHash) return deny('PINNED_PREFLIGHT_COVERAGE_CHANGED');
		quality.chargeBudget(runId, operationId, { executionDurationMs }, settled);
		const payload = payloadFor(status, outputHash);
		store.appendEvent(createEvent({ eventType: 'TOOL_EXECUTION_COMPLETED', runId, runtimeRevision,
			causalId: operationId, input: payload, payload, now: runtime.now() }));
	});
	if (status !== 'PASS' || outputHash === null) return { snapshot };
	return publish(outputHash);
}
