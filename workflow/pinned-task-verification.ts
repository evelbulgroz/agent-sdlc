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
import { pinnedCheckTimeoutCap, withPinnedPreparedMounts, type PinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';
import { assertPinnedLayerCurrent } from './pinned-manifest-guard.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import { initializeTaskQualityBudget } from './task-quality-budget.ts';
import { readSegmentVerificationInput } from './task-segment-verification-input.ts';

type Runtime = Parameters<typeof readSegmentVerificationInput>[0];
type Snapshot = Parameters<typeof readSegmentVerificationInput>[1];
// Trusted engine port; mount source read-only, isolate scratch and credentials, and settle after all descendants stop.
export type PinnedVerificationRunner = (input: Readonly<{
	argv: readonly string[]; snapshotDirectory: string; readOnlySource: true;
	maxOutputBytes: number; timeoutMs: number; signal: AbortSignal; preparedMounts?: PinnedPreparedMounts;
}>) => Promise<Readonly<{ exitCode: number; output: string }>>;
const checkResult = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

function deny(message: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', message);
}

const OUTPUT_TAIL_BYTES = 2048;
type CheckFailureReason = 'PINNED_CHECK_BASELINE_FAILED' | 'PINNED_CHECK_CANDIDATE_FAILED' | 'PINNED_CHECK_UNUSABLE' |
	'PINNED_PREPARATION_FAILED' | 'PINNED_LAYER_STALE';
export const PINNED_CHECK_FAILURE_REASONS: ReadonlySet<string> = new Set<CheckFailureReason>([
	'PINNED_CHECK_BASELINE_FAILED', 'PINNED_CHECK_CANDIDATE_FAILED', 'PINNED_CHECK_UNUSABLE',
	'PINNED_PREPARATION_FAILED', 'PINNED_LAYER_STALE',
]);
export const PINNED_HOST_PREFLIGHT_FAILURE_REASONS: ReadonlySet<string> = new Set([
	'PINNED_HOST_PREFLIGHT_BASELINE_FAILED', 'PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED', 'PINNED_HOST_PREFLIGHT_UNUSABLE',
]);

function outputTail(output: string): string {
	const bytes = Buffer.from(output);
	if (bytes.length <= OUTPUT_TAIL_BYTES) return output;
	let start = bytes.length - OUTPUT_TAIL_BYTES;
	while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
	return bytes.subarray(start).toString('utf8');
}

function checkFailed(message: string, reason: CheckFailureReason, result?: { exitCode: number; output: string }): never {
	throw new SdlcError('TASK_EXECUTION_FAILED', message, result
		? { reason, exitCode: result.exitCode, outputTail: outputTail(result.output) } : { reason });
}

type FrozenCheckContext = Pick<ReturnType<typeof readPinnedTaskContext>, 'task' | 'approval' | 'profile' | 'capability'>;
function matchFrozenCheck({ task, approval, profile, capability }: FrozenCheckContext, command: readonly string[]) {
	const matches = [...resolveFrozenRouteChecks(capability, resolveCommandPolicy(profile), approval, [task])]
		.filter(([, check]) => sha256(check.argv) === sha256(command));
	if (matches.length !== 1) return deny('Task verification command must match one frozen named check');
	return matches[0];
}

async function runCheck(runtime: Runtime, runner: PinnedVerificationRunner, treeSha: string, targetPackage: string,
	check: { argv: readonly string[]; maxOutputBytes: number },
	secretPaths: Parameters<typeof writePinnedCheckSnapshot>[4], timeoutMs: number, signal: AbortSignal) {
	const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const started = performance.now();
	const elapsed = () => Math.ceil(performance.now() - started);
	let directory: string | undefined;
	try {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-task-verification-'));
		writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, treeSha, directory, secretPaths, boundedSignal);
		boundedSignal.throwIfAborted();
		const parsed = checkResult.safeParse(await withPinnedPreparedMounts(runtime.rootDir, targetPackage, preparedMounts =>
			runner(Object.freeze({
				argv: check.argv, snapshotDirectory: directory as string, readOnlySource: true,
				maxOutputBytes: check.maxOutputBytes, timeoutMs, signal: boundedSignal,
				...(preparedMounts ? { preparedMounts } : {}),
			}))));
		boundedSignal.throwIfAborted();
		const executionDurationMs = elapsed();
		if (!parsed.success || executionDurationMs > timeoutMs || Buffer.byteLength(parsed.data.output) > check.maxOutputBytes) {
			return { ok: false as const, executionDurationMs };
		}
		return { ok: true as const, executionDurationMs, result: parsed.data };
	} catch (error) {
		const failure = error instanceof SdlcError && error.code === 'TASK_EXECUTION_FAILED' &&
			(error.metadata.reason === 'PINNED_PREPARATION_FAILED' || error.metadata.reason === 'PINNED_LAYER_STALE') ? error : undefined;
		return { ok: false as const, executionDurationMs: elapsed(), failure };
	} finally {
		if (directory) fs.rmSync(directory, { recursive: true, force: true });
	}
}

// Runs the frozen task check on the base tree before a segment opens; holds no budget and stores no receipt.
export async function runPinnedBaseCheck(
	runtime: Runtime, snapshot: Snapshot, taskId: string, baseTreeSha: string, runner: PinnedVerificationRunner, signal: AbortSignal,
): Promise<void> {
	if (typeof runner !== 'function') return deny('An isolated engine verification runner is required');
	signal.throwIfAborted();
	const context = readPinnedTaskContext(runtime, snapshot, taskId);
	const command = context.task.verificationCommand;
	if (!context.approval.allowedOperations.runAllowlistedCommands || !command?.length) {
		return deny('Task has no frozen verification command to prove on the base tree');
	}
	const [, check] = matchFrozenCheck(context, command);
	const run = await runCheck(runtime, runner, baseTreeSha, context.task.targetPackage, check, context.secretPaths,
		pinnedCheckTimeoutCap(runtime.rootDir, context.task.targetPackage), signal);
	if (!run.ok && run.failure) throw run.failure;
	if (!run.ok) return checkFailed('Independent base verification did not finish with usable evidence', 'PINNED_CHECK_UNUSABLE');
	if (run.result.exitCode !== 0) {
		return checkFailed('Pinned check failed on the base snapshot', 'PINNED_CHECK_BASELINE_FAILED', run.result);
	}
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
	const { runtimeStore: store, artifactStore } = runtime;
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
		const [checkId, check] = matchFrozenCheck({ task, approval, profile, capability }, command);
		return { checkId, check, secretPaths, policy, qualityPolicyHash: plan.qualityPolicyHash };
	};
	const bound = basis();
	const { task: { targetPackage, parentTreeSha }, profile: hostProfile } = readPinnedTaskContext(runtime, snapshot, source.taskId);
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
		const timeoutMs = Math.min(pinnedCheckTimeoutCap(runtime.rootDir, targetPackage), bound.policy.execution.maxTotalDurationMs - ledger.counters.executionDurationMs);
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
	try {
		assertPinnedLayerCurrent({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, config: hostProfile.verificationPreparation,
			targetPackage, baseTreeSha: parentTreeSha, candidateTreeSha: source.candidate.treeSha });
	} catch (error) {
		quality.chargeBudget(runId, verificationId, { executionDurationMs: 0 }, 'interrupted');
		throw error;
	}
	const run = await runCheck(runtime, runner, source.candidate.treeSha, targetPackage, bound.check, bound.secretPaths, timeoutMs, signal);
	if (!run.ok) {
		quality.chargeBudget(runId, verificationId, { executionDurationMs: run.executionDurationMs }, 'interrupted');
		if (run.failure) throw run.failure;
		return checkFailed('Independent task verification did not finish with usable evidence', 'PINNED_CHECK_UNUSABLE');
	}
	const { result, executionDurationMs } = run;
	const usage = { executionDurationMs };
	if (result.exitCode !== 0) {
		quality.chargeBudget(runId, verificationId, usage);
		return checkFailed('Independent task verification command failed', 'PINNED_CHECK_CANDIDATE_FAILED', result);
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
