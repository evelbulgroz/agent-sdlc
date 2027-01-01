// One host-preflight phase: admission, disposable worktree, hydration, preparation, and verify.
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildHostCommandEnv, passEnvSecrets, redactSecrets, runHostCommandSync } from '../execution/host-command-environment.ts';
import { finalPreparationHook } from '../execution/verification-preparation.ts';
import type { HostProfile } from '../host/host-profile.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { createEvent, sha256, type RuntimeEvent, type RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { executePreflightVerifier, type PreflightFailResult, type PreflightPassResult } from '../review/verifier.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import { hydrateWorktree } from './hydration.ts';
import { resolveHydrationPlan } from './hydration-steps.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import { withPinnedHostWorktree } from './pinned-host-worktree.ts';

export type HostPreflightPhase = 'base' | 'candidate';
export type HostPreflightConfig = NonNullable<NonNullable<HostProfile['implementationRoutes']>['routes'][number]['hostPreflight']>;
type Approval = ReturnType<typeof getSelectedApproval>;

export class CommandReturnedLoss extends Error {
	constructor() { super('Pinned host preflight returned before its outcome was stored'); this.name = 'CommandReturnedLoss'; }
}

export function denyHostPreflight(reason: string, cause?: string): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', cause ? `Pinned host preflight cannot proceed: ${reason}: ${cause}` : 'Pinned host preflight cannot proceed',
		cause ? { reason, cause } : { reason });
}

export function unusableHostPreflight(phase: HostPreflightPhase, stage: string, extra: Record<string, string> = {}): never {
	throw new SdlcError('TASK_EXECUTION_FAILED', 'Pinned host preflight is unusable', {
		reason: 'PINNED_HOST_PREFLIGHT_UNUSABLE', phase, stage, ...extra,
	});
}

export function hostPreflightStore(runtime: WorkflowRuntimeLike): RuntimeStore {
	const store = runtime.runtimeStore;
	if (!(store instanceof RuntimeStore)) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	return store;
}

export function hostPreflightEvents(events: readonly RuntimeEvent[], phase: HostPreflightPhase) {
	const kind = phase === 'base' ? 'pinned-host-preflight-base' : 'pinned-canonical-preflight';
	return {
		admissions: events.filter(event => event.eventType === 'TOOL_EXECUTION_REQUESTED' && event.payload.kind === 'pinned-canonical-preflight-admission' && event.payload.mode === 'host' && event.payload.phase === phase),
		outcomes: events.filter(event => event.eventType === 'VERIFICATION_PASSED' && event.payload.mode === 'host' && event.payload.kind === kind),
	};
}

export function hostPreflightEventIntact(event: RuntimeEvent | undefined): event is RuntimeEvent {
	return !!event?.inputHash && event.inputHash === sha256(event.payload);
}

export function frozenHostPreflightHashes(profile: HostProfile, hostPreflight: HostPreflightConfig) {
	return { verifyHash: sha256(profile.verify), hydrationHash: sha256(resolveHydrationPlan(profile)), hostPreflightHash: sha256(hostPreflight) };
}

function requireRunner(runtime: WorkflowRuntimeLike) {
	const port = runtime.frozenRouteWorkspace?.codexCandidateQualification;
	const hostCommand = port?.hostCommand;
	if (!port?.signal || typeof port.preflightRunner !== 'function' || !hostCommand) denyHostPreflight('PINNED_HOST_PREFLIGHT_RUNNER_REQUIRED');
	return { signal: port.signal, hostCommand };
}

function admit(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, store: RuntimeStore, payload: Record<string, unknown>) {
	const sync = store.database.prepare('PRAGMA synchronous').get()?.synchronous;
	if (store.database.isTransaction || (sync !== 2 && sync !== 3)) denyHostPreflight('PINNED_PREFLIGHT_DURABLE_STORE_REQUIRED');
	const phase = payload.phase === 'candidate' ? 'candidate' : 'base';
	store.transaction(() => {
		const { admissions, outcomes } = hostPreflightEvents(store.listEvents(snapshot.runId), phase);
		if (admissions.length || outcomes.length) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
		store.appendEvent(createEvent({
			eventType: 'TOOL_EXECUTION_REQUESTED', runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision,
			causalId: `pinned-host-preflight-${phase}-admission`, input: payload, payload, now: runtime.now(),
		}));
	});
}

function failFromVerifier(phase: HostPreflightPhase, result: PreflightFailResult): never {
	if (result.failurePacket.failedCommand.startsWith('verification-preparation:')) unusableHostPreflight(phase, 'preparation');
	const reason = phase === 'base' ? 'PINNED_HOST_PREFLIGHT_BASELINE_FAILED' : 'PINNED_HOST_PREFLIGHT_CANDIDATE_FAILED';
	throw new SdlcError('TASK_EXECUTION_FAILED', 'Pinned host preflight did not pass', {
		reason, phase,
		...(typeof result.outputArtifact === 'string' ? { failurePacketArtifact: result.outputArtifact } : {}),
		...(typeof result.rawOutputArtifact === 'string' ? { rawOutputArtifact: result.rawOutputArtifact } : {}),
	});
}

function classify(phase: HostPreflightPhase, error: unknown, timedOut: boolean): never {
	if (timedOut) unusableHostPreflight(phase, 'timeout');
	if (error instanceof SdlcError && error.code === 'TASK_EXECUTION_FAILED') {
		throw new SdlcError(error.code, error.message, { ...error.metadata, phase: error.metadata.phase ?? phase });
	}
	if (error instanceof SdlcError && error.code === 'HYDRATION_FAILED') unusableHostPreflight(phase, 'hydration');
	if (error instanceof SdlcError && error.code === 'AUTHORIZATION_INVALID') unusableHostPreflight(phase, 'preparation');
	throw error;
}

/** One package keeps that target. Several packages are impact-built together. */
export function pinnedHydrationTarget(
	planTasks: readonly { readonly targetPackage: string }[],
	allowedPackages: readonly string[],
): { targetPackage: string | null; allowedPackages: readonly string[] } {
	const distinct = [...new Set(planTasks.map(task => task.targetPackage))];
	if (distinct.length === 1) return { targetPackage: distinct[0] ?? null, allowedPackages };
	return { targetPackage: null, allowedPackages: [...new Set([...allowedPackages, ...distinct])] };
}

export async function runHostPreflightPhase(input: {
	runtime: WorkflowRuntimeLike; snapshot: Readonly<RuntimeState>; phase: HostPreflightPhase; profile: HostProfile;
	hostPreflight: HostPreflightConfig; targetTreeSha: string; baseCommitSha: string; coverageHash: string;
	preflightPlanHash: string; baseEventHash?: string; approval: Approval;
	planTasks: readonly { readonly taskId: string; readonly targetPackage: string; readonly pathPrefixes?: readonly string[] }[];
}): Promise<{ removalError: string | null; verifier: PreflightPassResult }> {
	const { runtime, snapshot, phase, profile, hostPreflight, targetTreeSha, baseCommitSha, approval, planTasks } = input;
	const store = hostPreflightStore(runtime);
	const deadlineAtMs = readRegisteredImplementationBinding(store, snapshot, runtime.now()).binding.deadlineAtMs;
	const budgetMs = Math.min(hostPreflight.timeoutMs, deadlineAtMs - runtime.now().getTime());
	if (budgetMs <= 0) unusableHostPreflight(phase, 'deadline');
	const { signal, hostCommand } = requireRunner(runtime);
	hostCommand.assertPassEnv(hostPreflight.passEnv);
	const startedAt = performance.now();
	const remaining = () => budgetMs - (performance.now() - startedAt);
	const listedHome = hostPreflight.passEnv.includes('HOME');
	const runDir = path.join(liveRunRoot(runtime.rootDir), snapshot.runId);
	const privateHome = path.join(runDir, `.host-preflight-${phase}-home`);
	const privateTmp = path.join(runDir, `.host-preflight-${phase}-tmp`);
	let env: Record<string, string>;
	try {
		env = buildHostCommandEnv({ passEnv: hostPreflight.passEnv, source: process.env, pathValue: process.env.PATH ?? '', privateHome, privateTmp });
	} catch (error) { classify(phase, error, false); }
	const secrets = passEnvSecrets(hostPreflight.passEnv, process.env);
	let timedOut = false;
	const expired = () => { timedOut = true; throw Object.assign(new Error('Pinned host preflight timed out'), { code: 'ETIMEDOUT' }); };
	const redact = (value: string) => redactSecrets(value, secrets);
	const exec = async (command: string, args: readonly string[] = [], options?: { cwd?: string }) => {
		const timeoutMs = Math.floor(remaining());
		if (timeoutMs <= 0 || signal.aborted) expired();
		const result = await hostCommand.run({ argv: [command, ...args], cwd: options?.cwd ?? runDir, env, timeoutMs, signal });
		const stdout = redact(result.stdout);
		const stderr = redact(result.stderr);
		if (result.timedOut || signal.aborted) {
			timedOut = true;
			throw Object.assign(new Error('Pinned host preflight timed out'), { code: 'ETIMEDOUT', stdout, stderr });
		}
		if (result.exitCode !== 0) {
			throw Object.assign(new Error('Pinned host preflight exited'), { status: result.exitCode, stdout, stderr, signal: null, killed: false });
		}
		return stdout;
	};
	const artifacts = {
		writeJson: (prefix: string, payload: unknown) => runtime.artifactStore.writeJson(prefix, redactSecrets(payload, secrets)),
		readJson: (hash: string) => runtime.artifactStore.readJson(hash),
		artifactsDir: runtime.artifactStore.artifactsDir,
		writeText: (prefix: string, content: string) => runtime.artifactStore.writeText(prefix, content),
	};
	admit(runtime, snapshot, store, {
		kind: 'pinned-canonical-preflight-admission', mode: 'host', phase, stateHash: sha256(snapshot),
		preflightPlanHash: input.preflightPlanHash, targetTreeSha, coverageHash: input.coverageHash, timeoutMs: budgetMs,
		...(input.baseEventHash ? { baseEventHash: input.baseEventHash } : {}),
	});
	let failure: unknown = null;
	let outcome: { removalError: string | null; verifier: PreflightPassResult } | null = null;
	try {
		fs.mkdirSync(privateTmp, { recursive: true, mode: 0o700 });
		if (!listedHome) fs.mkdirSync(privateHome, { recursive: true, mode: 0o700 });
		const hosted = await withPinnedHostWorktree({
			rootDir: runtime.rootDir, runDir, relativePath: phase === 'base' ? 'worktree' : 'worktrees/integration',
			baseCommitSha, treeSha: targetTreeSha, gitCli: runtime.gitCli,
			body: async worktreeDir => {
				const hydration = pinnedHydrationTarget(planTasks, approval.allowedPackages);
				await hydrateWorktree({
					worktreeDir, allowedPackages: hydration.allowedPackages, targetPackage: hydration.targetPackage,
					profile, sourceRoot: runtime.rootDir, runner: exec, now: runtime.now(),
				});
				return executePreflightVerifier({
					runId: snapshot.runId, generation: snapshot.activeGeneration ?? 0, worktreeDir, rootDir: runtime.rootDir,
					profile, verify: profile.verify, baseCommitSha, targetTreeSha, targetPaths: approval.allowedPathPrefixes,
					artifactStore: artifacts, execCli: exec, candidateWorkspace: approval.candidateWorkspace,
					allowedPackages: approval.allowedPackages, candidateCoverage: approval.candidateCoverage,
					prepare: finalPreparationHook({
						runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision, worktreeDir,
						execCli: (command, args, options) => {
							const timeoutMs = Math.floor(remaining());
							if (timeoutMs <= 0) expired();
							try {
								return runHostCommandSync([command, ...args], { cwd: typeof options?.cwd === 'string' ? options.cwd : worktreeDir, env, timeoutMs });
							} catch (error) {
								const failed = error as { code?: string; stdout?: unknown; stderr?: unknown };
								if (failed.code === 'ETIMEDOUT') timedOut = true;
								if (typeof failed.stdout === 'string') failed.stdout = redact(failed.stdout);
								if (typeof failed.stderr === 'string') failed.stderr = redact(failed.stderr);
								throw error;
							}
						},
						planTasks, authorizedPolicyHash: approval.preparationPolicyHash, frozenSelectionHash: snapshot.preparationSelectionHash,
						artifactStore: artifacts, runtimeStore: store, now: () => runtime.now(),
						timeoutMs: Math.max(0, Math.floor(remaining())), remainingMs: remaining,
					}),
				});
			},
		});
		if (hosted.value.status === 'PASS') outcome = { removalError: hosted.removalError === null ? null : redact(hosted.removalError), verifier: hosted.value };
		else failFromVerifier(phase, hosted.value);
	} catch (error) { failure = error; }
	finally {
		fs.rmSync(privateTmp, { recursive: true, force: true });
		if (!listedHome) fs.rmSync(privateHome, { recursive: true, force: true });
	}
	try { await runtime.onBoundary('pinned-host-preflight-command-returned', { runId: snapshot.runId, phase }); }
	catch { throw new CommandReturnedLoss(); }
	if (failure) classify(phase, failure, timedOut);
	if (!outcome) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	return outcome;
}
