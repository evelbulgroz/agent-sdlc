// Host-mode preflight: one run on the base tree, then one on the accepted candidate.
// An admission without an outcome is not rerun. The sandboxed preflight is not called.
import { mapCandidatePackages } from '../host/candidate-coverage.ts';
import { loadHostProfile, type HostProfile } from '../host/host-profile.ts';
import { createEvent, sha256, validatePreflightBinding, type RuntimeState } from '../policy/contracts.ts';
import { readImplementationSelection } from '../policy/implementation-selection.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { getSelectedApproval } from './pinned-authorization.ts';
import {
	CommandReturnedLoss, denyHostPreflight, frozenHostPreflightHashes, hostPreflightEventIntact, hostPreflightEvents,
	hostPreflightStore, runHostPreflightPhase, unusableHostPreflight, type HostPreflightConfig,
} from './pinned-host-preflight-phase.ts';
import { pinnedPreflightPlan } from './pinned-preflight-plan.ts';
import { evaluatePinnedPreflightCoverage } from './pinned-preflight-source.ts';
import { readPinnedQaForPreflight } from './pinned-slice-qa.ts';
import { PINNED_HOST_PREFLIGHT_FAILURE_REASONS } from './pinned-task-verification.ts';

type HostPlan = Extract<ReturnType<typeof pinnedPreflightPlan>, { mode: 'host' }>;

function routeSelection(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const profile = loadHostProfile(runtime.rootDir);
	const selection = readImplementationSelection(snapshot, runtime.runtimeStore.listEvents(snapshot.runId));
	const capability = selection && profile.implementationRoutes?.routes.find(route => route.routeId === selection.routeId);
	const hostPreflight = capability?.hostPreflight;
	if (!hostPreflight || !selection || !capability) return { profile, capability, hostPreflight: undefined };
	if (sha256(capability) !== selection.capabilityDigest) denyHostPreflight('IMPLEMENTATION_ROUTE_SELECTION_CHANGED');
	return { profile, capability, hostPreflight };
}

/** True only when the authorized route opts in. A digest mismatch denies instead of falling through. */
export function hostPreflightActive(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>): boolean {
	if (!snapshot.implementationSelectionHash) return false;
	return Boolean(routeSelection(runtime, snapshot).hostPreflight);
}

function hostPlanOf(plan: ReturnType<typeof pinnedPreflightPlan>): HostPlan {
	if (!('mode' in plan) || plan.mode !== 'host') denyHostPreflight('PINNED_PREFLIGHT_PLAN_CHANGED');
	return plan;
}

function confirmBase(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, profile: HostProfile, hostPreflight: HostPreflightConfig) {
	const { admissions, outcomes } = hostPreflightEvents(hostPreflightStore(runtime).listEvents(snapshot.runId), 'base');
	const [admission] = admissions;
	const [outcome] = outcomes;
	const hashes = frozenHostPreflightHashes(profile, hostPreflight);
	if (admissions.length !== 1 || outcomes.length !== 1 || !hostPreflightEventIntact(admission) || !hostPreflightEventIntact(outcome) ||
		admission.runtimeRevision !== snapshot.runtimeRevision || outcome.runtimeRevision !== snapshot.runtimeRevision ||
		admission.payload.stateHash !== sha256(snapshot) || admission.payload.preflightPlanHash !== outcome.payload.preflightPlanHash ||
		outcome.payload.admissionEventHash !== admission.inputHash || outcome.payload.status !== 'OK' ||
		outcome.payload.verifyHash !== hashes.verifyHash || outcome.payload.hydrationHash !== hashes.hydrationHash ||
		outcome.payload.hostPreflightHash !== hashes.hostPreflightHash) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
}

function segmentStillFits(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, timeoutMs: number) {
	const deadlineAtMs = readRegisteredImplementationBinding(hostPreflightStore(runtime), snapshot, runtime.now()).binding.deadlineAtMs;
	if (deadlineAtMs - runtime.now().getTime() < timeoutMs) unusableHostPreflight('base', 'deadline');
}

export async function runPinnedHostBasePreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>): Promise<'stop' | 'continue'> {
	if (!snapshot.implementationSelectionHash) return 'continue';
	const selected = routeSelection(runtime, snapshot);
	if (!selected.hostPreflight || !selected.capability) return 'continue';
	const { profile, hostPreflight } = selected;
	const store = hostPreflightStore(runtime);
	const { admissions, outcomes } = hostPreflightEvents(store.listEvents(snapshot.runId), 'base');
	if (admissions.length === 1 && outcomes.length === 1) {
		confirmBase(runtime, snapshot, profile, hostPreflight);
		segmentStillFits(runtime, snapshot, hostPreflight.timeoutMs);
		return 'continue';
	}
	if (admissions.length === 1 && outcomes.length === 0) {
		const [admission] = admissions;
		if (hostPreflightEventIntact(admission) && admission.runtimeRevision === snapshot.runtimeRevision && admission.payload.stateHash === sha256(snapshot)) return 'stop';
		denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	}
	if (admissions.length || outcomes.length) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const approval = getSelectedApproval(runtime, snapshot);
	const registered = readRegisteredImplementationBinding(store, snapshot, runtime.now());
	const targetTreeSha = String(runtime.gitCli('git', ['rev-parse', '--verify', `${approval.baseCommitSha}^{tree}`], {
		cwd: runtime.rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	})).trim();
	const hashes = frozenHostPreflightHashes(profile, hostPreflight);
	const mapped = mapCandidatePackages({
		changedPaths: [], candidateWorkspace: approval.candidateWorkspace ?? [],
		allowedPackages: approval.allowedPackages, allowedPathPrefixes: approval.allowedPathPrefixes,
	});
	const preflightPlanHash = sha256({ ...hashes, targetTreeSha });
	let ran: { removalError: string | null };
	try {
		ran = await runHostPreflightPhase({
			runtime, snapshot, phase: 'base', profile, hostPreflight, targetTreeSha, baseCommitSha: approval.baseCommitSha,
			coverageHash: sha256({ targetTreeSha, mode: profile.verify.coverage?.mode ?? null, validatedPackages: mapped.validatedPackages }),
			preflightPlanHash, approval, planTasks: registered.plan.tasks,
		});
	} catch (error) {
		if (error instanceof CommandReturnedLoss) return 'stop';
		throw error;
	}
	const admission = store.listEvents(snapshot.runId).find(event => event.causalId === 'pinned-host-preflight-base-admission');
	if (!admission?.inputHash) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const payload = {
		kind: 'pinned-host-preflight-base', mode: 'host', status: 'OK', targetTreeSha, ...hashes,
		admissionEventHash: admission.inputHash, preflightPlanHash, worktreeRemoval: ran.removalError,
	};
	store.appendEvent(createEvent({
		eventType: 'VERIFICATION_PASSED', runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision,
		causalId: 'pinned-host-preflight-base', input: payload, output: payload, payload, now: runtime.now(),
	}));
	segmentStillFits(runtime, snapshot, hostPreflight.timeoutMs);
	return 'continue';
}

function confirmCandidate(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const signal = runtime.frozenRouteWorkspace?.codexCandidateQualification?.signal;
	if (!signal || !snapshot.preflightBindingArtifact) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const proved = readPinnedQaForPreflight(runtime, snapshot, signal);
	const plan = hostPlanOf(pinnedPreflightPlan(runtime, snapshot, proved.context));
	if (sha256(plan) !== proved.link.preflightPlanHash) denyHostPreflight('PINNED_PREFLIGHT_PLAN_CHANGED');
	const events = hostPreflightStore(runtime).listEvents(snapshot.runId);
	const { admissions, outcomes } = hostPreflightEvents(events, 'candidate');
	const [admission] = admissions;
	const [outcome] = outcomes;
	const [baseEvent] = events.filter(event => event.eventType === 'VERIFICATION_PASSED' && event.payload.kind === 'pinned-host-preflight-base');
	const profile = loadHostProfile(runtime.rootDir);
	const hostPreflight = routeSelection(runtime, snapshot).hostPreflight;
	if (!hostPreflight) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const hashes = frozenHostPreflightHashes(profile, hostPreflight);
	const binding = validatePreflightBinding(runtime.artifactStore.readJson(snapshot.preflightBindingArtifact));
	const result = runtime.artifactStore.readJson(binding.preflightResultHash);
	const headField = profile.verify.headField ?? 'gitHeadSha';
	const approval = getSelectedApproval(runtime, snapshot);
	if (admissions.length !== 1 || outcomes.length !== 1 || !hostPreflightEventIntact(admission) || !hostPreflightEventIntact(baseEvent) ||
		outcome.payload.artifact !== snapshot.preflightBindingArtifact || outcome.payload.status !== 'OK' ||
		outcome.payload.targetTreeSha !== snapshot.targetTreeSha || outcome.payload.preflightPlanHash !== sha256(plan) ||
		outcome.payload.admissionEventHash !== admission.inputHash || outcome.payload.baseEventHash !== baseEvent.inputHash ||
		outcome.outputHash !== sha256(outcome.payload) || baseEvent.payload.verifyHash !== hashes.verifyHash ||
		baseEvent.payload.hydrationHash !== hashes.hydrationHash || baseEvent.payload.hostPreflightHash !== hashes.hostPreflightHash ||
		binding.status !== 'OK' || binding.canonical !== true || binding.baseCommitSha !== approval.baseCommitSha ||
		binding.targetTreeSha !== snapshot.targetTreeSha || binding.command !== plan.argv.join(' ') ||
		result.status !== (profile.verify.require?.status ?? 'OK') || result.canonical !== (profile.verify.require?.canonical ?? true) ||
		result[headField] !== approval.baseCommitSha || Object.hasOwn(result, 'qualificationHash')) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
}

export function pinnedCandidateFailureTask(integrationOrder: readonly string[]): string | undefined {
	return integrationOrder.at(-1);
}

function failCandidate(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>, error: unknown) {
	if (error instanceof CommandReturnedLoss) return { snapshot };
	const reason = error instanceof SdlcError ? error.metadata.reason : undefined;
	if (!(error instanceof SdlcError) || error.code !== 'TASK_EXECUTION_FAILED' || typeof reason !== 'string' ||
		!PINNED_HOST_PREFLIGHT_FAILURE_REASONS.has(reason)) throw error;
	const taskId = pinnedCandidateFailureTask(readRegisteredImplementationBinding(hostPreflightStore(runtime), snapshot, runtime.now()).plan.integrationOrder);
	return { snapshot: runtime.transition(snapshot, {
		to: 'FAILED', eventType: 'RUN_FAILED', causalId: `pinned_host_preflight_failed-${snapshot.runtimeRevision}`,
		updates: { activeModelOperationId: null, lastError: { code: error.code, message: error.message, metadata: { ...error.metadata, taskId } } },
		payload: { error: error.message, reason },
	}) };
}

export async function executePinnedHostPreflight(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const selected = routeSelection(runtime, snapshot);
	if (!selected.hostPreflight || !selected.capability) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const events = hostPreflightStore(runtime).listEvents(snapshot.runId);
	const { admissions, outcomes } = hostPreflightEvents(events, 'candidate');
	if (snapshot.preflightBindingArtifact || outcomes.length) {
		confirmCandidate(runtime, snapshot);
		return { snapshot };
	}
	if (admissions.length === 1 && outcomes.length === 0) {
		const [admission] = admissions;
		if (hostPreflightEventIntact(admission) && admission.runtimeRevision === snapshot.runtimeRevision && admission.payload.stateHash === sha256(snapshot)) return { snapshot };
		denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	}
	if (admissions.length) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const signal = runtime.frozenRouteWorkspace?.codexCandidateQualification?.signal;
	if (!signal) denyHostPreflight('PINNED_HOST_PREFLIGHT_RUNNER_REQUIRED');
	const proved = readPinnedQaForPreflight(runtime, snapshot, signal);
	const plan = hostPlanOf(pinnedPreflightPlan(runtime, snapshot, proved.context));
	if (sha256(plan) !== proved.link.preflightPlanHash) denyHostPreflight('PINNED_PREFLIGHT_PLAN_CHANGED');
	const evidence = evaluatePinnedPreflightCoverage(runtime, snapshot, proved.context, plan.paths, plan.allowedPathPrefixes);
	if (!evidence.pass) {
		denyHostPreflight('PINNED_PREFLIGHT_COVERAGE_NOT_PROVEN',
			JSON.stringify({ coveragePass: evidence.coverage.pass === true, failures: evidence.failures }).slice(0, 800));
	}
	const [baseEvent] = events.filter(event => event.eventType === 'VERIFICATION_PASSED' && event.payload.kind === 'pinned-host-preflight-base');
	const hashes = frozenHostPreflightHashes(selected.profile, selected.hostPreflight);
	if (!hostPreflightEventIntact(baseEvent) || baseEvent.payload.verifyHash !== hashes.verifyHash || baseEvent.payload.hydrationHash !== hashes.hydrationHash ||
		baseEvent.payload.hostPreflightHash !== hashes.hostPreflightHash) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const targetTreeSha = snapshot.targetTreeSha;
	if (typeof targetTreeSha !== 'string' || targetTreeSha !== plan.targetTreeSha) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
	const approval = getSelectedApproval(runtime, snapshot);
	try {
		const ran = await runHostPreflightPhase({
			runtime, snapshot, phase: 'candidate', profile: selected.profile, hostPreflight: selected.hostPreflight,
			targetTreeSha, baseCommitSha: approval.baseCommitSha, coverageHash: sha256(evidence), preflightPlanHash: sha256(plan),
			baseEventHash: baseEvent.inputHash ?? undefined, approval, planTasks: proved.context.plan.tasks,
		});
		const binding = validatePreflightBinding(ran.verifier.binding);
		const artifact = runtime.artifactStore.writeJson('preflight-binding', binding);
		const admission = hostPreflightStore(runtime).listEvents(snapshot.runId).find(event => event.causalId === 'pinned-host-preflight-candidate-admission');
		if (!admission?.inputHash || !baseEvent.inputHash) denyHostPreflight('PINNED_HOST_PREFLIGHT_UNBOUND');
		const next = runtime.transition(snapshot, {
			to: 'VERIFYING_PREFLIGHT', eventType: 'VERIFICATION_PASSED', causalId: 'pinned-host-preflight-candidate',
			updates: { preflightBindingArtifact: artifact },
			payload: {
				kind: 'pinned-canonical-preflight', mode: 'host', artifact, status: 'OK', targetTreeSha,
				preflightPlanHash: sha256(plan), admissionEventHash: admission.inputHash, baseEventHash: baseEvent.inputHash,
				worktreeRemoval: ran.removalError,
			},
		});
		await runtime.onBoundary('pinned-host-preflight-bound', { runId: snapshot.runId, phase: 'candidate' });
		return { snapshot: next };
	} catch (error) { return failCandidate(runtime, snapshot, error); }
}
