import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { resolveCommandPolicy } from '../host/command-policy.ts';
import { readLatestTaskImplementationAttempt } from '../persistence/implementation-attempts.ts';
import type { VerificationReceipt } from '../persistence/quality-verification.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { canonicalJson, sha256 } from '../policy/contracts.ts';
import { getCheckpointQualityPolicy } from '../policy/contracts/quality-policy.ts';
import { RELIABILITY_SCHEMA_VERSION } from '../policy/contracts/reliability-records.ts';
import { recordVerificationAttempt } from '../policy/reliability.ts';
import { SdlcError } from '../policy/errors.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';
import { writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import { initializeTaskQualityBudget } from './task-quality-budget.ts';
import { readSegmentVerificationInput } from './task-segment-verification-input.ts';

type Runtime = Parameters<typeof readSegmentVerificationInput>[0];
type Snapshot = Parameters<typeof readSegmentVerificationInput>[1];
// Trusted engine port; mount source read-only, isolate scratch and credentials, and settle after all descendants stop.
export type PinnedVerificationRunner = (input: Readonly<{
	argv: readonly string[]; snapshotDirectory: string; readOnlySource: true;
	maxOutputBytes: number; timeoutMs: number; signal: AbortSignal;
}>) => Promise<Readonly<{ exitCode: number; output: string }>>;
const checkResult = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

function deny(message: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', message);
}

export function assertPinnedCommandReceipt(
	runtime: Runtime, runId: string, command: readonly string[],
	source: ReturnType<typeof readSegmentVerificationInput>['receipt'], receiptHash: string,
) {
	const proof = runtime.runtimeStore.quality.getVerificationReceipt(runId, receiptHash);
	if (!proof || sha256(proof) !== receiptHash || proof.runId !== runId || proof.taskId !== source.taskId ||
		proof.executionRevision !== 0 || proof.treeSha !== source.candidate.treeSha || sha256(proof.command) !== sha256(command)) {
		return deny('Pinned command receipt does not verify the current candidate');
	}
	const artifact = runtime.artifactStore.readJson(proof.artifactHash);
	if (artifact.kind !== 'pinned-task-command-verification' || artifact.sourceReceiptHash !== sha256(source) ||
		sha256(`${canonicalJson(artifact)}\n`) !== proof.artifactHash) {
		return deny('Task verification does not belong to the closed segment');
	}
	return proof;
}

function recordPassedCommand(
	runtime: Runtime, snapshot: Snapshot, source: { operationId: string; taskId: string }, receipt: VerificationReceipt,
) {
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore) || receipt.status !== 'passed' || receipt.exitCode !== 0 || receipt.command.length === 0) {
		return deny('Pinned command receipt does not verify the current candidate');
	}
	recordVerificationAttempt(store, {
		schemaVersion: RELIABILITY_SCHEMA_VERSION, attemptId: `pinned-post:${source.operationId}`,
		runId: snapshot.runId, taskId: source.taskId, command: [...receipt.command], attempt: 1,
		phase: 'post-implementation', status: receipt.status, exitCode: receipt.exitCode,
		occurredAt: runtime.now().toISOString(),
	});
}

export async function verifyPinnedTaskCommand(
	runtime: Runtime, snapshot: Snapshot, operationId: string, runner: PinnedVerificationRunner, signal: AbortSignal,
): Promise<{ receiptHash: string; receipt: VerificationReceipt }> {
	if (typeof runner !== 'function') return deny('An isolated engine verification runner is required');
	signal.throwIfAborted();
	const { rootDir, gitCli, runtimeStore: store, artifactStore } = runtime;
	const { runId } = snapshot;
	const { quality } = store;
	const { receipt: source } = readSegmentVerificationInput(runtime, snapshot, operationId);
	const basis = () => {
		const { task, approval, profile, capability, plan, parentSelectionDigest, secretPaths } =
			readPinnedTaskContext(runtime, snapshot, source.taskId);
		const policy = getCheckpointQualityPolicy(plan);
		const command = task.verificationCommand;
		const attempt = readLatestTaskImplementationAttempt(store, runId, source.taskId)?.input;
		if (!policy || !approval.allowedOperations.runAllowlistedCommands || !command?.length ||
			attempt?.attemptId !== source.attemptId || attempt.runtimeRevision !== snapshot.runtimeRevision ||
			quality.getCurrentTaskRevision(runId, source.taskId) ||
			sha256({ task, secretPaths, parentSelectionDigest }) !== source.scopeDigest) {
			return deny('Closed candidate has no current frozen task verification command');
		}
		const matches = [...resolveFrozenRouteChecks(capability, resolveCommandPolicy(profile), approval, [task])]
			.filter(([, check]) => sha256(check.argv) === sha256(command));
		if (matches.length !== 1) return deny('Task verification command must match one frozen named check');
		const [[checkId, check]] = matches;
		return { checkId, check, secretPaths, policy, qualityPolicyHash: plan.qualityPolicyHash };
	};
	const bound = basis();
	const binding = sha256(bound);
	const assertCurrent = () => {
		if (sha256(basis()) !== binding) return deny('Closed task verification scope changed');
	};
	const artifact = {
		schemaVersion: '1.0.0', kind: 'pinned-task-command-verification',
		sourceReceiptHash: sha256(source), verificationBindingHash: binding,
		checkId: bound.checkId, command: bound.check.argv, exitCode: 0,
	};
	const receipt: VerificationReceipt = {
		schemaVersion: '1.0.0', runId, taskId: source.taskId, executionRevision: 0,
		treeSha: source.candidate.treeSha, command: [...bound.check.argv],
		artifactHash: sha256(`${canonicalJson(artifact)}\n`), exitCode: 0, status: 'passed',
	};
	const receiptHash = sha256(receipt);
	const verificationId = `pinned-verification-${receiptHash}`;
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return deny('Verification requires durable admission');
	const admission = store.transaction(() => {
		assertCurrent();
		const ledger = initializeTaskQualityBudget(quality, runId, bound.qualityPolicyHash, bound.policy);
		const existing = ledger.reservations.find(entry => entry.operationId === verificationId);
		if (existing) {
			const saved = quality.getVerificationReceipt(runId, receiptHash);
			if (existing.status !== 'consumed' || !saved || sha256(saved) !== receiptHash ||
				sha256(artifactStore.readJson(receipt.artifactHash)) !== sha256(artifact)) {
				return deny('Previously admitted task verification has no reusable passing receipt');
			}
			return { timeoutMs: 0 };
		}
		const timeoutMs = Math.min(30_000, bound.policy.execution.maxTotalDurationMs - ledger.counters.executionDurationMs);
		if (timeoutMs <= 0) throw new SdlcError('BUDGET_EXHAUSTED', 'Task verification duration exhausted');
		quality.reserveBudget(runId, { operationId: verificationId, kind: 'execution',
			checkpointId: `task:${source.taskId}`, candidateRevision: 0, status: 'reserved' });
		return { timeoutMs };
	});
	const { timeoutMs } = admission;
	if (!timeoutMs) {
		recordPassedCommand(runtime, snapshot, source, receipt);
		return { receiptHash, receipt };
	}
	const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const started = performance.now();
	const elapsed = () => Math.ceil(performance.now() - started);
	let directory: string | undefined;
	let result: z.infer<typeof checkResult>;
	let executionDurationMs: number;
	try {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-task-verification-'));
		writePinnedCheckSnapshot(rootDir, gitCli, source.candidate.treeSha, directory, bound.secretPaths, boundedSignal);
		boundedSignal.throwIfAborted();
		const parsed = checkResult.safeParse(await runner(Object.freeze({
			argv: bound.check.argv, snapshotDirectory: directory, readOnlySource: true,
			maxOutputBytes: bound.check.maxOutputBytes, timeoutMs, signal: boundedSignal,
		})));
		boundedSignal.throwIfAborted();
		executionDurationMs = elapsed();
		if (!parsed.success || executionDurationMs > timeoutMs || Buffer.byteLength(parsed.data.output) > bound.check.maxOutputBytes) {
			return deny('Independent verification exceeded its deadline or returned unusable output');
		}
		result = parsed.data;
	} catch {
		quality.chargeBudget(runId, verificationId, { executionDurationMs: elapsed() }, 'interrupted');
		throw new SdlcError('TASK_EXECUTION_FAILED', 'Independent task verification did not finish with usable evidence');
	} finally {
		if (directory) fs.rmSync(directory, { recursive: true, force: true });
	}
	const usage = { executionDurationMs };
	if (result.exitCode !== 0) {
		quality.chargeBudget(runId, verificationId, usage);
		throw new SdlcError('TASK_EXECUTION_FAILED', 'Independent task verification command failed');
	}
	try {
		if (sha256(readSegmentVerificationInput(runtime, snapshot, operationId).receipt) !== sha256(source)) {
			return deny('Closed candidate changed during independent verification');
		}
		return store.transaction(() => {
			signal.throwIfAborted();
			assertCurrent();
			if (artifactStore.writeJson('pinned-task-command-verification', artifact) !== receipt.artifactHash ||
				quality.saveVerificationReceipt(receipt) !== receiptHash) return deny('Verification receipt did not match its artifact');
			quality.chargeBudget(runId, verificationId, usage);
			recordPassedCommand(runtime, snapshot, source, receipt);
			return { receiptHash, receipt };
		});
	} catch (error) {
		quality.chargeBudget(runId, verificationId, usage, 'interrupted');
		throw error;
	}
}
