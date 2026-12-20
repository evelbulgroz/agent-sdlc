import { z } from 'zod';
import { readStoredProductObligations } from '../cli/product-obligations-file.ts';
import { bindPilotBaseBrief, buildPilotBaseBrief } from '../execution/pilot-base-brief.ts';
import { assertTaskPlanHash, createEvent, sha256, type RuntimeState } from '../policy/contracts.ts';
import { Hash } from '../policy/contracts/quality-primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { hashPilotActivationManifest, PilotActivationManifestSchema } from '../policy/pilot-activation-manifest.ts';
import { hashPilotPlanningManifest, PilotPlanningManifestSchema } from '../policy/pilot-planning-manifest.ts';
import { ProductObligationsDocumentSchema } from '../policy/product-quality-plan.ts';
import { getAndValidateAuthorization, type WorkflowRuntimeLike } from './node-helpers.ts';
import { assertPilotBasePolicy } from './pilot-base-policy.ts';
import { parseSpecification } from './specification.ts';

const EVENT = 'PILOT_PLANNING_BOUND';
const Binding = z.strictObject({
	arm: z.enum(['api', 'codex']),
	scopeId: z.string().min(1).max(256).refine((id) => id === id.trim()),
	manifest: PilotPlanningManifestSchema,
	manifestHash: Hash,
	activation: z.strictObject({ manifestHash: Hash, manifest: PilotActivationManifestSchema }).optional(),
});
type Binding = z.input<typeof Binding>;

function validBinding(payload: z.output<typeof Binding>, runId: string): boolean {
	if (payload.manifestHash !== hashPilotPlanningManifest(payload.manifest)) return false;
	const { activation } = payload;
	return !activation || (
		activation.manifestHash === hashPilotActivationManifest(activation.manifest) &&
		activation.manifest[payload.arm].runId === runId &&
		activation.manifest.budget.scopeId === payload.scopeId &&
		hashPilotPlanningManifest(activation.manifest.planning) === payload.manifestHash
	);
}

/** Internal event: a future qualified activation path must establish operator approval before writing it. */
export function pilotPlanningBoundEvent(snapshot: Pick<RuntimeState, 'runId' | 'runtimeRevision'>, input: Binding) {
	const payload = Binding.parse(input);
	if (!validBinding(payload, snapshot.runId)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot planning manifest digest does not match approval');
	}
	return createEvent({
		runId: snapshot.runId, runtimeRevision: snapshot.runtimeRevision,
		eventType: EVENT, causalId: 'pilot-planning-bound', payload,
	});
}

export function readVerifiedPilotPlanningBinding(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	const bindings = runtime.runtimeStore.listEvents(snapshot.runId).filter(({ eventType }) => eventType === EVENT);
	if (bindings.length === 0) return;
	const first = Binding.safeParse(bindings[0]?.payload);
	if (!first.success || !validBinding(first.data, snapshot.runId) ||
		bindings.some(({ payload }) => sha256(payload) !== sha256(first.data))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot planning binding is missing or inconsistent');
	}
	const activation = first.data.activation?.manifest;
	if (activation) {
		const nowMs = runtime.now().getTime();
		if (!Number.isFinite(nowMs) || activation.budget.deadlineAtMs <= nowMs) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot activation deadline has elapsed');
		}
		assertPilotBasePolicy(runtime.rootDir, runtime.gitCli, activation.planning.baseCommitSha, activation.policy);
	}
	const auth = getAndValidateAuthorization(runtime, snapshot);
	const plan = runtime.runtimeStore.getTaskPlan(snapshot.runId);
	const obligations = ProductObligationsDocumentSchema.safeParse(readStoredProductObligations(runtime.rootDir, snapshot.runId));
	if (!plan || !obligations.success || plan.baseCommitSha !== auth.baseCommitSha) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot needs its pinned base, plan, and admitted obligations');
	}
	assertTaskPlanHash(plan, snapshot.taskPlanHash);
	const draft = parseSpecification(JSON.stringify(runtime.artifactStore.readJson(snapshot.draftArtifact)));
	const brief = buildPilotBaseBrief(draft, plan, sha256(obligations.data));
	const actual = bindPilotBaseBrief(brief, auth);
	if (actual.approvedSpecHash !== auth.approvedSpecHash || hashPilotPlanningManifest(actual) !== first.data.manifestHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot planning bindings drifted from the approved preview');
	}
	return first.data;
}

export function assertOrdinaryDispatchPermitted(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	if (readVerifiedPilotPlanningBinding(runtime, snapshot)) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Live pilot dispatch is disabled; the ordinary route cannot consume a pilot plan');
	}
}
