import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RepositoryModelGovernor, type RepositoryModelGovernorOptions } from '../adapters/model-governor.ts';
import { MinimalExecutor, type MinimalExecutorOptions } from '../execution/minimal-executor.ts';
import { pilotStagePrompt } from '../execution/minimal-prompt.ts';
import { computeWorktreeDigest } from '../execution/minimal-verification.ts';
import { startPilotFixtureBridge } from '../execution/pilot-fixture-bridge.ts';
import { fixtureToolInstructions } from '../execution/pilot-fixture-tools.ts';
import { assertToolPathContained } from '../execution/tool-path-guards.ts';
import type { ArtifactStore } from '../persistence/artifacts.ts';
import { HASH_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { auditPilotCandidateIsolation } from './pilot-candidate-isolation.ts';
import { recordPilotTaskAccountEvidence, type PilotAccountReader } from './pilot-task-account-evidence.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';
import { runApprovedPilotTaskPair } from './pilot-task-pair.ts';
import { capturePilotReceiptLedger, PilotTaskPairReceipt } from './pilot-task-receipt.ts';
import { reviewPilotTaskCandidate } from './pilot-task-review.ts';

type Pair = Parameters<typeof runApprovedPilotTaskPair>[0];
type Launch = Parameters<Pair['executeTask']>[0];
type Stage = Parameters<Pair['executeTask']>[1];
type Measurement = Awaited<ReturnType<Pair['measure']>>;
type Pins = Omit<Measurement, 'engineCommit' | 'governorCommit'> & { policyFileSha256: string; codexVersion: string };
type Bridge = Awaited<ReturnType<typeof startPilotFixtureBridge>>;
type PreparedTask = {
	specSummary: string;
	acceptanceCriteria: readonly string[];
	command: readonly string[];
	leaseFile: string;
	checkSnapshot: NonNullable<Parameters<typeof startPilotFixtureBridge>[0]['checkSnapshot']>;
	execCli: MinimalExecutorOptions['execCli'];
	verify(): Promise<boolean>;
};
type BoundOwner = {
	readImplementationAccount?: PilotAccountReader;
	executeApi: NonNullable<RepositoryModelGovernorOptions['execute']>;
	assessApi: NonNullable<RepositoryModelGovernorOptions['assessReservation']>;
	executeCodex(input: {
		taskId: string; candidateBindingHash: string; estimatedMicrousd: number;
		segment: { prompt: string; structuredOutputSchema: typeof completionSchema; signal: AbortSignal };
		openBridge(attemptId: string, signal: AbortSignal): Promise<{
			url: string; token: string; fence(): Promise<string>; close(): Promise<void>;
		}>;
	}): Promise<unknown>;
};
const completionSchema = {
	type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string' } },
} as const;

/** Internal production composition. Only the trusted host may prepare isolated candidates, commands and evidence. */
export async function runLivePilotTaskPair({
	owner, measureSources, candidates, prepareTask, reviewEvidence, roleRegistry, artifactStore, signal, ...pair
}: Pick<Pair, 'input' | 'approvedHash' | 'snapshots' | 'rootDir' | 'gitCli' | 'now'> & {
	owner: Pick<Pair, 'register' | 'inspect'> & {
		stateRoot: string;
		measure(): Promise<{ pins: Pins }>;
		bind(binding: { scopeId: string; registrationHash: string; pins: Pins }): Promise<BoundOwner>;
	};
	measureSources(): Promise<Pick<Measurement, 'engineCommit' | 'governorCommit'>>;
	candidates: Record<Launch['arm'], string>;
	prepareTask(launch: Launch, task: Stage): Promise<PreparedTask>;
	reviewEvidence(launch: Launch, candidateDigest: string): Promise<Omit<Parameters<typeof reviewPilotTaskCandidate>[0],
		'runId' | 'governor' | 'worktreeDir' | 'measureCandidate' | 'route' | 'settlementHash' | 'scope' | 'taskIds'>>;
	roleRegistry: MinimalExecutorOptions['roleRegistry'];
	artifactStore: Pick<ArtifactStore, 'writeJson'>;
	signal: AbortSignal;
}) {
	const ready = new Set<Launch['arm']>();
	const planFreezeReceipts: Partial<Record<Launch['arm'], string>> = {};
	const fences: Record<Launch['arm'], { taskId: string; evidenceHash: string }[]> = { api: [], codex: [] };
	let active: Promise<BoundOwner> | undefined;
	const bind = ({ scopeId, registrationHash, grant }: Launch) => {
		const { activation, pins } = grant;
		return active ??= owner.bind({ scopeId, registrationHash, pins: {
			policyFileSha256: activation.policy.baseFileSha256, effectivePolicyHash: activation.policy.effectivePolicyHash,
			codexExecutableSha256: activation.codex.executableSha256, codexCompanionSha256: pins.codexCompanionSha256,
			codexLaunchConfigHash: activation.codex.launchConfigHash,
			codexVersion: activation.codex.version,
		} });
	};
	const modelPort = (bound: BoundOwner) => new RepositoryModelGovernor({
		execute: bound.executeApi, assessReservation: bound.assessApi, executeOptions: { stateRoot: owner.stateRoot },
	});
	const scope = ({ grant }: Launch) => {
		const { planning } = grant.activation;
		return planning.schemaVersion === '2.0.0' ? [...new Set(planning.tasks.flatMap(task => task.authoredPaths))].sort() : [];
	};
	signal.throwIfAborted();
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(pair.input);
	if (pair.approvedHash !== approvalHash || !grant.codexTaskReservations) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Live pilot needs approved per-task Codex reservations');
	}
	const reservations = new Map(grant.codexTaskReservations.map(row => [row.taskId, row.estimatedMicrousd]));
	const apiRoot = fs.realpathSync(candidates.api);
	const codexRoot = fs.realpathSync(candidates.codex);
	if (apiRoot === codexRoot || apiRoot.startsWith(`${codexRoot}${path.sep}`) || codexRoot.startsWith(`${apiRoot}${path.sep}`) ||
		[apiRoot, codexRoot].some(root => root === path.parse(root).root)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Live pilot arms require separate candidates');
	}
	const roots = { api: apiRoot, codex: codexRoot };
	const workspaceIdentity = auditPilotCandidateIsolation(roots);
	const measureCandidate = (launch: Launch) => computeWorktreeDigest(roots[launch.arm], scope(launch));
	const report = await runApprovedPilotTaskPair({
		...pair, register: owner.register.bind(owner), inspect: owner.inspect.bind(owner), measureCandidate,
		async measure() {
			const [sources, measurement] = await Promise.all([measureSources(), owner.measure()]);
			if (measurement.pins.codexVersion !== grant.activation.codex.version) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Live pilot Codex version differs from approval');
			}
			return { ...sources, ...measurement.pins };
		},
		async executeTask(launch, task) {
			signal.throwIfAborted();
			const { arm, runId, grant } = launch;
			const worktreeDir = roots[arm];
			const { readablePaths, planning } = grant.activation;
			if (!ready.has(arm)) {
				for (const { path, sha256 } of launch.baseContext.files) {
					const file = assertToolPathContained(worktreeDir, path, planning.allowedPathPrefixes);
					if (fs.realpathSync(file) !== file || !fs.lstatSync(file).isFile() ||
						createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== sha256) {
						throw new SdlcError('AUTHORIZATION_INVALID', 'Live pilot candidate does not match the approved starting bytes');
					}
				}
				ready.add(arm);
				if (planning.schemaVersion === '2.0.0') {
					try {
						const { tasks, expectedBaseBriefHash, expectedTaskPlanHash } = planning;
						planFreezeReceipts[arm] = artifactStore.writeJson('pilot-plan-freeze-attestation', {
							kind: 'pilot-plan-freeze-attestation', schemaVersion: '1.0.0',
							approvalHash, manifestHash: sha256(grant.activation), scopeId: launch.scopeId, arm, runId,
							comparisonTaskPlanHash: expectedTaskPlanHash,
							frozenTaskPlanHash: sha256({ expectedBaseBriefHash, tasks }),
							frozenAtMs: pair.now().getTime(),
						}, { redactionStatus: 'redacted' });
					} catch {
						// Missing freeze evidence prevents scoring without discarding the arm receipt.
					}
				}
			}
			if (task.removedPaths.length || task.generatedOutputs.length) {
				throw new SdlcError('OPERATION_NOT_PERMITTED', 'Live pilot tools support replacement of approved files only');
			}
			const stage = await prepareTask(launch, task);
			const taskBrief = {
				taskId: task.taskId, worktreeDir, specSummary: stage.specSummary, acceptanceCriteria: stage.acceptanceCriteria,
				authoredPaths: task.authoredPaths, allowedWritePathPrefixes: planning.allowedPathPrefixes,
			};
			const bound = await bind(launch);
			let bridge: Bridge | undefined;
			let checkedDigest: string | undefined;
			let opened = false;
			const open = async (attemptId: string) => {
				if (opened) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot stage may open only one bridge');
				opened = true;
				return bridge = await startPilotFixtureBridge({
					worktreeDir, readablePaths, authoredPaths: task.authoredPaths, allowedPathPrefixes: planning.allowedPathPrefixes,
					maxToolCalls: 150, lease: { leaseFile: stage.leaseFile, attemptId },
					async checkSnapshot(files, checkSignal) {
						const digest = measureCandidate(launch);
						checkedDigest = undefined;
						const output = await stage.checkSnapshot(files, checkSignal);
						if (output.exitCode === 0 && !checkSignal.aborted && measureCandidate(launch) === digest) checkedDigest = digest;
						return output;
					},
				});
			};
			try {
				if (arm === 'api') {
					const local = await open(`api-${task.taskId}`);
					if (!local.toolSurface) throw new SdlcError('AUTHORIZATION_INVALID', 'Missing bounded pilot tool surface');
					const result = await new MinimalExecutor({
						governor: modelPort(bound), roleRegistry, artifactStore, execCli: stage.execCli,
					}).execute({
						runId, ...taskBrief,
						pilotFixtureTools: local.toolSurface, verificationCommands: [stage.command], maxSourceEditIterations: 1,
					});
					if (result.status !== 'completed') return { status: 'failed' };
				} else {
					const estimatedMicrousd = reservations.get(task.taskId);
					if (estimatedMicrousd === undefined) throw new SdlcError('AUTHORIZATION_INVALID', 'Missing approved segment allowance');
					const result = await bound.executeCodex({
						taskId: task.taskId, candidateBindingHash: computeWorktreeDigest(worktreeDir, readablePaths),
						estimatedMicrousd,
						segment: { prompt: pilotStagePrompt(taskBrief, fixtureToolInstructions),
							structuredOutputSchema: completionSchema, signal },
						async openBridge(attemptId, bridgeSignal) {
							bridgeSignal.throwIfAborted();
							const local = await open(attemptId);
							return { url: local.url, token: local.token, close: local.close,
								async fence() {
									const { evidenceHash } = local.revokeAndDrain();
									if (!evidenceHash) throw new SdlcError('AUTHORIZATION_INVALID', 'Cannot prove pilot candidate quiescence');
									return evidenceHash;
								} };
						},
					});
					if (!result || typeof result !== 'object' || !('status' in result) || result.status !== 'finished' ||
						!('result' in result) || !result.result || typeof result.result !== 'object' ||
						!('status' in result.result) || result.result.status !== 'succeeded') return { status: 'failed' };
				}
				signal.throwIfAborted();
				const fence = bridge?.revokeAndDrain();
				if (!fence?.evidenceHash || fence.candidateUncertain) return { status: 'failed' };
				const verifiedDigest = measureCandidate(launch);
				if (checkedDigest !== verifiedDigest || !await stage.verify() || measureCandidate(launch) !== verifiedDigest) return { status: 'failed' };
				fences[arm].push({ taskId: task.taskId, evidenceHash: fence.evidenceHash });
				return { status: 'completed' };
			} finally {
				await bridge?.close();
			}
		},
		async review(launch, candidateDigest) {
			signal.throwIfAborted();
			const route = launch.grant.activation.reviewRoutes[0];
			const { planning } = launch.grant.activation;
			if (!route || planning.schemaVersion !== '2.0.0') throw new SdlcError('AUTHORIZATION_INVALID', 'Missing live pilot QA binding');
			const governor = modelPort(await bind(launch));
			const evidence = await reviewEvidence(launch, candidateDigest);
			signal.throwIfAborted();
			if (measureCandidate(launch) !== candidateDigest) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate changed before QA');
			return reviewPilotTaskCandidate({
				...evidence, route, scope: scope(launch), taskIds: planning.tasks.map(task => task.taskId),
				runId: launch.runId, governor, worktreeDir: roots[launch.arm], measureCandidate: () => measureCandidate(launch),
				settlementHash(operationId) {
					const row = owner.inspect(launch.scopeId).attempts.at(-1);
					if (row?.request.operationId === operationId && row.request.runId === launch.runId &&
						row.request.phase === 'qa' && row.request.routeId === route.routeId && row.usage?.kind === 'complete') return row.quiescenceHash;
				},
			});
		},
	});
	const receipt = PilotTaskPairReceipt.parse({
		kind: 'pilot-task-pair-receipt', schemaVersion: '1.0.0', approvalHash,
		manifestHash: sha256(grant.activation), armOrder: grant.armOrder ?? ['api', 'codex'],
		engineRevision: grant.pins.engineCommit, governorRevision: grant.pins.governorCommit,
		ledger: capturePilotReceiptLedger(() => owner.inspect(report.scopeId), grant.activation.budget.registrationHash),
		...report,
	});
	const receiptHash = artifactStore.writeJson('pilot-task-pair-receipt', receipt, { redactionStatus: 'redacted' });
	const bound = await active?.catch(() => undefined);
	const modelAccountReceipts = bound?.readImplementationAccount ? recordPilotTaskAccountEvidence({
		receipt, receiptHash, artifactStore, read: bound.readImplementationAccount,
		runIds: { api: grant.activation.api.runId, codex: grant.activation.codex.runId },
	}) : {};
	const implementationIsolationReceipts: Partial<Record<Launch['arm'], string>> = {};
	try {
		const finalIdentity = auditPilotCandidateIsolation(roots);
		for (const arm of receipt.armOrder) {
			const state = receipt.arms[arm];
			if (workspaceIdentity[arm] !== finalIdentity[arm] || state?.review?.status !== 'PASS' ||
				fences[arm].length !== state.tasks.length ||
				fences[arm].some((row, index) => row.taskId !== state.tasks[index] || !HASH_PATTERN.test(row.evidenceHash))) continue;
			implementationIsolationReceipts[arm] = artifactStore.writeJson('pilot-implementation-isolation-observation', {
				kind: 'pilot-implementation-isolation-observation', schemaVersion: '1.0.0', arm, runId: grant.activation[arm].runId,
				approvalHash, manifestHash: receipt.manifestHash, scopeId: report.scopeId, receiptHash,
				candidateDigest: state.review.candidateDigest, workspaceIdentityHash: workspaceIdentity[arm], fences: fences[arm],
				toolProfile: arm === 'api' ? 'fixed-api-tool-surface-v1' : 'governed-codex-bridge-v1',
			}, { redactionStatus: 'redacted' });
		}
	} catch {
		// If we cannot attest the terminal workspace, retain only the evidence already established.
	}
	return { ...report, receiptHash, planFreezeReceipts, modelAccountReceipts, implementationIsolationReceipts };
}
