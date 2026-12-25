import type { ImplementationBindingRef, ImplementationRunBinding } from '@evelbulgroz/model-usage-govenor';
import { z } from 'zod';
import type { RuntimeStore } from '../persistence/runtime-store.ts';
import {
	assertTaskPlanHash, createEvent, sha256, type RunAuthorizationRecord, type RuntimeEvent,
	type RuntimeState, type TaskPlan,
} from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { assertAuthorizationMatchesImplementationSelection, readImplementationSelection } from '../policy/implementation-selection.ts';

type Store = Pick<RuntimeStore, 'transaction' | 'getRun' | 'getTaskPlan' | 'getTaskPlanForPolicy' | 'getAuthorization' | 'listEvents'> & {
	appendEvent(event: Readonly<RuntimeEvent>): unknown;
};
type FrozenRevision = Pick<RuntimeState, 'runId' | 'runtimeRevision'>;
type PinnedApproval = Extract<RunAuthorizationRecord, { implementationRouteId: string }>;
type FrozenInputs = {
	state: Readonly<RuntimeState>;
	plan: Readonly<TaskPlan>;
	approval: Readonly<PinnedApproval>;
};
type RegistrationPort = {
	qualify(inputs: FrozenInputs): Promise<ImplementationRunBinding>;
	register(binding: Readonly<ImplementationRunBinding>): Promise<ImplementationBindingRef>;
};

const INTENT = 'IMPLEMENTATION_REGISTRATION_INTENDED';
const COMPLETED = 'IMPLEMENTATION_REGISTRATION_COMPLETED';
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const bindingSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'), runId: identifier, consumer: z.literal('agent-sdlc'),
	profile: identifier, criticProfiles: z.array(identifier), routeId: identifier,
	transport: z.enum(['api-call', 'cli-segment']), credentialMode: identifier,
	approvalDigest: digest, baseCommitSha: z.string().regex(/^[a-f0-9]{40}$/),
	planDigest: digest, policyDigest: digest, runtimeDigest: digest, dataScopeDigest: digest,
	deadlineAtMs: z.number().int().positive(), costCeilingMicrousd: z.number().int().positive(),
});
const refSchema = z.strictObject({ runId: identifier, digest });

export function assertUnpinnedWorkspace(
	store: Pick<Store, 'getAuthorization' | 'listEvents'>, state: Readonly<RuntimeState>,
): void {
	const approval = store.getAuthorization(state.runId);
	if (state.implementationSelectionHash || (approval?.schemaVersion === '2.0.0' && approval.implementationRouteId !== null)) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Approved implementation pin cannot enter the unpinned implementation workflow');
	}
	if (state.repairAccountingVersion && store.listEvents(state.runId)
		.some(event => event.eventType === INTENT || event.eventType === COMPLETED)) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Registered route cannot enter the unpinned implementation workflow');
	}
}

function frozenInputs(store: Store, expected: FrozenRevision, now: Date): FrozenInputs {
	const state = store.getRun(expected.runId);
	const freezes = store.listEvents(state.runId).filter(event => event.eventType === 'PLAN_FROZEN');
	if (state.state !== 'PREPARING_WORKSPACE' || state.runtimeRevision !== expected.runtimeRevision ||
		!state.repairAccountingVersion || !state.taskPlanFrozen || freezes.length !== 1 ||
		freezes[0].runtimeRevision !== state.runtimeRevision || freezes[0].stateHash !== sha256(state)) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Route registration requires the current frozen workspace boundary');
	}
	const approval = store.getAuthorization(state.runId);
	const plan = store.getTaskPlan(state.runId);
	if (approval?.schemaVersion !== '2.0.0' || approval.implementationRouteId === null ||
		plan?.schemaVersion !== '2.0.0' || plan.runId !== state.runId ||
		approval.runId !== state.runId || approval.approvedSpecHash !== state.approvedSpecHash ||
		(approval.taskManifestHash ?? null) !== (state.taskManifestHash ?? null) ||
		approval.approvedPlanPolicyHash !== state.approvedPlanPolicyHash ||
		approval.baseCommitSha !== plan.baseCommitSha ||
		!approval.allowedOperations?.editIsolatedWorktree) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Route registration requires the current approved plan and edit authority');
	}
	if (!(Date.parse(approval.expiresAt) > now.getTime())) {
		throw new SdlcError('AUTHORIZATION_EXPIRED', 'Frozen route registration approval has expired');
	}
	assertTaskPlanHash(plan, state.taskPlanHash);
	assertTaskPlanHash(store.getTaskPlanForPolicy(state.runId, approval.approvedPlanPolicyHash), state.taskPlanHash);
	return { state, plan, approval };
}

function validateBinding(value: unknown, { state, approval }: FrozenInputs, now: Date): ImplementationRunBinding {
	const result = bindingSchema.safeParse(value);
	if (!result.success) throw new SdlcError('INVALID_CONTRACT', 'Invalid qualified route registration input');
	const binding = result.data;
	if (binding.runId !== state.runId || binding.planDigest !== state.taskPlanHash ||
		binding.approvalDigest !== sha256(approval) || binding.baseCommitSha !== approval.baseCommitSha ||
		binding.routeId !== approval.implementationRouteId || binding.transport !== approval.implementationTransport ||
		binding.credentialMode !== approval.implementationCredentialMode ||
		binding.costCeilingMicrousd !== approval.implementationCostCeilingMicrousd ||
		binding.dataScopeDigest !== sha256(approval.implementationDataScope) ||
		binding.deadlineAtMs > Date.parse(approval.expiresAt) ||
		binding.criticProfiles.includes(binding.profile) ||
		new Set(binding.criticProfiles).size !== binding.criticProfiles.length ||
		(binding.transport === 'api-call' && binding.credentialMode !== 'dedicated-api-key')) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Qualified registration does not match the live frozen approval');
	}
	if (binding.deadlineAtMs <= now.getTime()) {
		throw new SdlcError('AUTHORIZATION_EXPIRED', 'Frozen route binding deadline has expired');
	}
	return binding;
}

function records(all: readonly Readonly<RuntimeEvent>[], boundary: { runtimeRevision: number; stateHash: string | null }) {
	const events = all.filter(event => event.eventType === INTENT || event.eventType === COMPLETED);
	const [intent, completed] = events;
	if (events.length > 2 || (intent && intent.eventType !== INTENT) || (completed && completed.eventType !== COMPLETED) ||
		events.some(event => event.runtimeRevision !== boundary.runtimeRevision ||
			!boundary.stateHash || event.stateHash !== boundary.stateHash || event.inputHash !== sha256(event.payload))) {
		throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Inconsistent frozen route registration events');
	}
	return { intent, completed };
}

export function readRegisteredImplementationBinding(store: Store, state: Readonly<RuntimeState>, now: Date) {
	const events = store.listEvents(state.runId);
	const selection = readImplementationSelection(state, events);
	const freezes = events.filter(event => event.eventType === 'PLAN_FROZEN');
	const freeze = freezes[0];
	if (!selection || state.repairAccountingVersion !== '1.0.0' || !state.taskPlanFrozen ||
		freezes.length !== 1 || !freeze.stateHash || freeze.runtimeRevision > state.runtimeRevision) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'API admission requires a registered frozen selection');
	}
	const approval = store.getAuthorization(state.runId);
	assertAuthorizationMatchesImplementationSelection(approval, selection);
	const plan = store.getTaskPlan(state.runId);
	if (approval?.schemaVersion !== '2.0.0' || approval.implementationRouteId === null ||
		approval.approvedSpecHash !== state.approvedSpecHash || approval.approvedPlanPolicyHash !== state.approvedPlanPolicyHash ||
		!approval.allowedOperations.editIsolatedWorktree || plan?.schemaVersion !== '2.0.0' ||
		plan.runId !== state.runId || approval.baseCommitSha !== plan.baseCommitSha ||
		plan.taskManifestHash !== selection.taskManifestHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'API admission requires the current frozen approval');
	}
	assertTaskPlanHash(plan, state.taskPlanHash);
	assertTaskPlanHash(store.getTaskPlanForPolicy(state.runId, approval.approvedPlanPolicyHash), state.taskPlanHash);
	const { intent, completed } = records(events, freeze);
	if (!intent || !completed) throw new SdlcError('OPERATION_NOT_PERMITTED', 'API admission requires a completed registration');
	const binding = validateBinding(intent.payload, { state, plan, approval }, now);
	return { binding, ref: validateRef(completed.payload, binding), plan, approval, capabilityDigest: selection.capabilityDigest };
}

function validateRef(value: unknown, binding: Readonly<ImplementationRunBinding>): ImplementationBindingRef {
	const result = refSchema.safeParse(value);
	// The closed binding uses ASCII strings and safe integers, so both canonical JSON encoders agree.
	if (!result.success || result.data.runId !== binding.runId || result.data.digest !== sha256(binding)) {
		throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Governor reference does not match the committed registration intent');
	}
	return result.data;
}

export function authorizeFrozenRouteRegistration(
	store: Store, expected: FrozenRevision, binding: Readonly<ImplementationRunBinding>, now: Date,
): boolean {
	return store.transaction(() => {
		const inputs = frozenInputs(store, expected, now);
		const { intent } = records(store.listEvents(inputs.state.runId), { ...inputs.state, stateHash: sha256(inputs.state) });
		const candidate = bindingSchema.safeParse(binding);
		return !!intent && candidate.success &&
			sha256(validateBinding(intent.payload, inputs, now)) === sha256(candidate.data);
	});
}

export async function registerFrozenImplementationRoute(
	store: Store, expected: FrozenRevision, port: RegistrationPort, clock: () => Date,
): Promise<ImplementationBindingRef> {
	function stage(candidate?: ImplementationRunBinding) {
		return store.transaction(() => {
			const now = clock();
			const inputs = frozenInputs(store, expected, now);
			const { intent, completed } = records(store.listEvents(inputs.state.runId), { ...inputs.state, stateHash: sha256(inputs.state) });
			if (intent) {
				const binding = validateBinding(intent.payload, inputs, now);
				if (candidate && sha256(validateBinding(candidate, inputs, now)) !== intent.inputHash) {
					throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Concurrent route qualification changed the registration intent');
				}
				return { inputs, binding, ref: completed ? validateRef(completed.payload, binding) : null };
			}
			if (!candidate) return { inputs, binding: null, ref: null };
			const binding = validateBinding(candidate, inputs, now);
			append(store, inputs.state, INTENT, { ...binding }, now);
			return { inputs, binding, ref: null };
		});
	}
	let staged = stage();
	if (!staged.binding) staged = stage(await port.qualify(staged.inputs));
	if (staged.ref) return staged.ref;
	if (!staged.binding) throw new SdlcError('INVALID_CONTRACT', 'Route qualification returned no registration binding');
	const binding = staged.binding;
	const ref = validateRef(await port.register(structuredClone(binding)), binding);
	return store.transaction(() => {
		const now = clock();
		const inputs = frozenInputs(store, expected, now);
		const { intent, completed } = records(store.listEvents(inputs.state.runId), { ...inputs.state, stateHash: sha256(inputs.state) });
		validateBinding(binding, inputs, now);
		if (!intent || intent.inputHash !== sha256(binding)) {
			throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Route registration intent changed during governor registration');
		}
		if (completed) return validateRef(completed.payload, binding);
		append(store, inputs.state, COMPLETED, { ...ref }, now);
		return ref;
	});
}

function append(store: Store, state: Readonly<RuntimeState>, eventType: typeof INTENT | typeof COMPLETED,
	payload: Record<string, unknown>, now: Date): void {
	store.appendEvent(createEvent({
		runId: state.runId, runtimeRevision: state.runtimeRevision, state, eventType,
		causalId: `route-registration:${state.runtimeRevision}`, input: payload, payload, now,
	}));
}
