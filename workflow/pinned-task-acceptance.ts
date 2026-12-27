import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { casesFromReport } from '../acceptance/command-evidence.ts';
import { EvidenceReportError, MAX_REPORT_BYTES } from '../acceptance/report-formats.ts';
import { selectedCaseIdentities } from '../host/command-evidence.ts';
import { assertEvidenceDirectory } from '../host/evidence-files.ts';
import type { CommandRunner } from '../host/evidence-types.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import type { CommandRegistration } from '../policy/contracts/quality-evidence-schema.ts';
import type { CandidateBinding, Obligation } from '../policy/contracts/quality-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { assertPinnedSnapshotFiles, writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { PREPARED_CHECK_TIMEOUT_MS, withPinnedPreparedMounts, type PinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';
import { readPinnedTaskContext } from './pinned-task-context.ts';
import { assertPinnedCommandReceipt } from './pinned-task-verification.ts';
import { executeCheckpointObligations, qualityTaskBinding } from './quality-checkpoints.ts';
import { readSegmentVerificationInput } from './task-segment-verification-input.ts';

// Trusted engine port: each call uses a fresh report channel, a read-only source mount and no host credentials.
// The deadline covers all adapter steps; the call settles only after its descendants stop.
export type PinnedAcceptanceRunner = (input: Readonly<{
	registration: Readonly<CommandRegistration>; baseCommitSha: string; snapshotDirectory: string;
	readOnlySource: true; timeoutMs: number; maxReportBytes: number; signal: AbortSignal;
	preparedMounts?: PinnedPreparedMounts;
}>) => Promise<Readonly<{ exitCode: number; reportBytes: Buffer }>>;

export type PinnedTaskAcceptance = { bindingHash: string | null; sourceHash: string | null; receiptHashes: string[] };

export function pinnedTaskObligations(plan: ReturnType<typeof readPinnedTaskContext>['plan'], taskId: string) {
	const obligations = plan.evidenceObligations.filter(entry => entry.owner.kind === 'task' && entry.owner.id === taskId);
	assertPinnedEvidenceAdapters(plan, obligations);
	return obligations;
}

export function assertPinnedEvidenceAdapters(
	plan: ReturnType<typeof readPinnedTaskContext>['plan'], obligations: Obligation[],
	assertSupported?: (registration: Readonly<CommandRegistration>) => void,
) {
	for (const obligation of obligations) {
		const adapter = plan.adapterBindings.find(entry => sha256(entry) === obligation.adapterBindingHash);
		if (adapter?.caseIdentity !== 'case-file-criterion') return stop('Pinned acceptance requires source-bound case reporting');
		assertSupported?.(adapter);
	}
}

function stop(message: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', message);
}

function privateChild(parent: string, name: string) {
	assertEvidenceDirectory(parent);
	const target = path.join(parent, name);
	let created = false;
	try { fs.mkdirSync(target, { mode: 0o700 }); created = true; }
	catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
	}
	assertEvidenceDirectory(target);
	return { target, created };
}

export async function collectPinnedTaskAcceptance(
	runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, operationId: string,
	verificationReceiptHash: string, runner: PinnedAcceptanceRunner, signal: AbortSignal,
): Promise<PinnedTaskAcceptance> {
	const { runtimeStore: store, artifactStore, rootDir, gitCli, now, frozenRouteWorkspace } = runtime;
	if (!(store instanceof RuntimeStore) || typeof runner !== 'function') return stop('Isolated task acceptance runner unavailable');
	const { runId } = snapshot;
	const pinned = { runtimeStore: store, artifactStore, rootDir, gitCli, now, frozenRouteWorkspace };
	const { receipt: source } = readSegmentVerificationInput(pinned, snapshot, operationId);
	const { task, plan, secretPaths } = readPinnedTaskContext(pinned, snapshot, source.taskId);
	const assertCurrent = () => {
		signal.throwIfAborted();
		if (sha256(readSegmentVerificationInput(pinned, snapshot, operationId).receipt) !== sha256(source)) {
			return stop('Candidate changed before publishing acceptance evidence');
		}
		if (!task.verificationCommand?.length) return stop('Acceptance evidence requires a frozen verification command');
		assertPinnedCommandReceipt(pinned, runId, task.verificationCommand, source, verificationReceiptHash);
	};
	assertCurrent();
	const obligations = pinnedTaskObligations(plan, task.taskId);
	if (!obligations.length) return { bindingHash: null, sourceHash: null, receiptHashes: [] };
	const treeSha = source.candidate.treeSha;
	const registryId = `pinned-evidence-${sha256({ source, verificationReceiptHash }).slice(0, 40)}`;
	const evidence = preparePinnedEvidence({
		runtime, snapshot, plan, treeSha, registryId, obligations, targetPackage: task.targetPackage,
		secretPaths, runner, signal, assertCurrent,
		bind: sourceHash => qualityTaskBinding(snapshot, plan, {
			...task, targetTreeSha: treeSha, patchHash: source.patchHash,
		}, sha256({ sourceHash, verificationReceiptHash, sourceReceiptHash: sha256(source) })),
	});
	return { bindingHash: sha256(evidence.binding), sourceHash: evidence.sourceHash, receiptHashes: await evidence.collect() };
}

export function preparePinnedEvidence({
	runtime, snapshot, plan, treeSha, registryId, obligations, targetPackage, secretPaths, runner, signal, assertCurrent, bind,
	requireExisting = false,
}: {
	runtime: WorkflowRuntimeLike; snapshot: Readonly<RuntimeState>; plan: ReturnType<typeof readPinnedTaskContext>['plan'];
	treeSha: string; registryId: string; obligations: Obligation[]; targetPackage: string; secretPaths: readonly string[];
	runner: PinnedAcceptanceRunner; signal: AbortSignal; assertCurrent: () => void;
	bind: (sourceHash: string) => CandidateBinding; requireExisting?: boolean;
}) {
	const { runtimeStore: store, rootDir, gitCli } = runtime;
	if (!(store instanceof RuntimeStore) || typeof runner !== 'function') return stop('Isolated acceptance runner unavailable');
	const { runId } = snapshot;
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (store.database.isTransaction || (sync !== 2 && sync !== 3)) return stop('Acceptance evidence requires durable admission');
	assertPinnedEvidenceAdapters(plan, obligations);
	assertCurrent();
	const runDirectory = path.dirname(store.databasePath);
	const { target: parent } = privateChild(runDirectory, 'worktrees');
	const { target: artifactRoot } = privateChild(runDirectory, 'evidence-operations');
	if (requireExisting) assertEvidenceDirectory(path.join(parent, registryId));
	const files = writePinnedCheckSnapshot(rootDir, gitCli, treeSha, null, secretPaths, signal);
	const sourceHash = sha256({ treeSha, files });
	const binding = bind(sourceHash);
	const { preparationHash } = binding;
	const bindingHash = sha256(binding);
	const registration = {
		runId, registryId, kind: binding.checkpointKind, ownerId: binding.ownerId,
		relativePath: `worktrees/${registryId}`, bindingHash, sourceHash,
	};
	if (requireExisting) {
		if (sha256(store.quality.getWorktree(runId, registryId)) !== sha256(registration)) return stop('Pinned evidence registration changed');
	} else store.quality.registerWorktree(registration);
	const { target: sourceDir, created } = privateChild(parent, registryId);
	if (requireExisting && created) return stop('Pinned evidence snapshot disappeared');
	if (created) writePinnedCheckSnapshot(rootDir, gitCli, treeSha, sourceDir, secretPaths, signal);
	const observeSource = () => {
		assertCurrent();
		assertPinnedSnapshotFiles(sourceDir, files, signal);
		return { treeSha, sourceHash, preparationHash };
	};
	observeSource();
	const run: CommandRunner = async (registration, request, worktreeDir) => {
		if (worktreeDir !== sourceDir || sha256(request.binding) !== bindingHash) return stop('Acceptance evidence binding changed');
		await observeSource();
		const budget = store.quality.getBudget(runId);
		const maxReportBytes = Math.min(MAX_REPORT_BYTES, registration.limits.maxReportBytes);
		const remainingMs = plan.qualityPolicy.execution.maxTotalDurationMs - (budget?.counters.executionDurationMs ?? Infinity);
		const { result, timeoutMs, boundedSignal, started } = await withPinnedPreparedMounts(rootDir, targetPackage, async preparedMounts => {
			const timeoutMs = Math.min(preparedMounts ? PREPARED_CHECK_TIMEOUT_MS : 30_000, registration.limits.timeoutMs, remainingMs);
			if (timeoutMs <= 0) return stop('Task acceptance duration exhausted');
			const boundedSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
			const started = performance.now();
			const result = await runner(Object.freeze({
				registration: structuredClone(registration), baseCommitSha: binding.baseCommitSha, snapshotDirectory: sourceDir,
				readOnlySource: true, timeoutMs, maxReportBytes, signal: boundedSignal,
				...(preparedMounts ? { preparedMounts } : {}),
			}));
			return { result, timeoutMs, boundedSignal, started };
		});
		if (boundedSignal.aborted || performance.now() - started > timeoutMs) throw new Error('timeout');
		if (!result || !Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255 ||
			!Buffer.isBuffer(result.reportBytes) || result.reportBytes.length > maxReportBytes) throw new Error('invalid-evidence');
		const reportBytes = Buffer.from(result.reportBytes);
		try {
			const cases = casesFromReport({ registration, selected: selectedCaseIdentities(request),
				code: result.exitCode, reportBytes, request }).map(row => {
				if (row.outcome === 'todo') throw new Error('invalid-evidence');
				return { ...row, outcome: row.outcome };
			});
			return { exitCode: result.exitCode, cases, reportBytes };
		} catch (error) {
			if (!(error instanceof EvidenceReportError)) throw error;
			return { exitCode: result.exitCode, cases: [], reportBytes, failureReason: error.code,
				sourceMismatch: error.sourceMismatch };
		}
	};
	function assertReceipts(receiptHashes: readonly string[]) {
		const discharged = receiptHashes.flatMap(hash => {
			const receipt = store.quality.getReceiptByHash(runId, hash);
			if (receipt?.status !== 'passed' || receipt.bindingHash !== bindingHash || sha256(receipt) !== hash) {
				return stop('Pinned acceptance receipt changed');
			}
			return receipt.dischargedObligationIds;
		}).sort();
		if (sha256(discharged) !== sha256(obligations.map(entry => entry.obligationId).sort())) {
			return stop('Pinned acceptance did not discharge every frozen obligation');
		}
	}
	return {
		binding, sourceHash, observeSource, assertReceipts,
		async collect() {
			const receiptHashes = await executeCheckpointObligations({
				runtime, snapshot, plan, binding, worktreeDir: sourceDir, registryId, obligations, observeSource: async () => observeSource(),
				isolatedCommand: { run, targetPackage, artifactRoot },
			});
			observeSource();
			assertReceipts(receiptHashes);
			return receiptHashes;
		},
	};
}
