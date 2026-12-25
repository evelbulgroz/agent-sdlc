import crypto from 'node:crypto';
import { resolveImplementationRouteCapability } from '../host/implementation-route-capability.ts';
import { createEvent, RUNTIME_SCHEMA_VERSION, sha256, type RuntimeState, validateRuntimeState, validateTaskManifest } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import {
	ImplementationSelectionInputSchema, type ImplementationSelection, type ImplementationSelectionInput,
} from '../policy/implementation-selection.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { approvedInputHash, parseSpecification, taskManifestHash } from './specification.ts';

export interface InitializeWorkflowOptions {
	runId: string;
	goal: string;
	authorVendor?: string | null;
	taskManifest?: unknown;
	expectedTaskManifestHash?: string | null;
	executor?: string | null;
	repairAccountingVersion?: RuntimeState['repairAccountingVersion'];
	implementationSelection?: ImplementationSelectionInput;
}

function bindSelection(
	rootDir: string, input: unknown, taskManifest: unknown, manifestHash: string | null,
): ImplementationSelection | undefined {
	if (input === undefined) return undefined;
	const selection = ImplementationSelectionInputSchema.safeParse(input);
	if (!selection.success || !manifestHash || validateTaskManifest(taskManifest).schemaVersion !== '2.0.0') {
		throw new SdlcError('INVALID_INPUT', 'Implementation selection requires a versioned task manifest and an exact capability digest');
	}
	const capability = resolveImplementationRouteCapability(rootDir, selection.data.routeId);
	if (sha256(capability) !== selection.data.capabilityDigest) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Implementation route capability changed before run initialization', {
			reason: 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED', routeId: selection.data.routeId,
		});
	}
	return { schemaVersion: '1.0.0', ...selection.data, taskManifestHash: manifestHash };
}

export function initializeWorkflowRun(runtime: Pick<WorkflowRuntimeLike,
	'rootDir' | 'runtimeStore' | 'artifactStore' | 'registry' | 'now' | 'transition'>, {
	runId, goal, authorVendor, taskManifest = null, expectedTaskManifestHash = null, executor = null,
	repairAccountingVersion, implementationSelection,
}: InitializeWorkflowOptions): Readonly<RuntimeState> {
	const resolvedTaskManifestHash = taskManifest === null ? null : taskManifestHash(taskManifest);
	if (expectedTaskManifestHash !== null && expectedTaskManifestHash !== resolvedTaskManifestHash) {
		throw new SdlcError('INVALID_CONTRACT', 'Task manifest bytes do not match the approved persisted manifest hash');
	}
	const selection = bindSelection(runtime.rootDir, implementationSelection, taskManifest, resolvedTaskManifestHash);
	const selectionBinding = selection ? { implementationSelectionHash: sha256(selection) } : {};
	const loaded = runtime.registry.load();
	const goalArtifact = runtime.artifactStore.writeText('goal', goal);
	const draft = parseSpecification(goal);
	const draftArtifact = runtime.artifactStore.writeJson('specification-draft', draft);
	const taskManifestArtifact = taskManifest === null ? null : runtime.artifactStore.writeJson('task-manifest', taskManifest);
	const now = runtime.now().toISOString();
	const initial = validateRuntimeState({
		schemaVersion: RUNTIME_SCHEMA_VERSION,
		runId,
		threadId: crypto.randomUUID(),
		runtimeRevision: 0,
		state: 'INITIALIZING',
		goalArtifact,
		draftArtifact,
		draftHash: approvedInputHash(draft, resolvedTaskManifestHash),
		taskManifestArtifact,
		taskManifestHash: resolvedTaskManifestHash,
		...(repairAccountingVersion ? { repairAccountingVersion } : {}),
		...(selection ? { repairAccountingVersion: '1.0.0', ...selectionBinding } : {}),
		completeness: { complete: false, missingFields: [], ambiguousFields: [] },
		pendingInterruptId: null,
		approvedSpecHash: null,
		authorVendor: authorVendor ?? null,
		...(typeof executor === 'string' && executor.length > 0 ? { executor } : {}),
		modelOperations: [],
		blockedReason: null,
		lastError: null,
		...loaded.hashes,
		completenessHash: null,
		activeModelOperationId: null,
		activeProposalArtifact: null,
		interviewRound: 0,
		specApprovalAttempt: 0,
		specCriticRepairPending: false,
		createdAt: now,
		updatedAt: now,
	});
	const initialEvent = createEvent({
		eventType: 'RUN_INITIALIZED',
		runId,
		runtimeRevision: 0,
		state: initial,
		input: { goalArtifact, ...selectionBinding },
		output: { draftArtifact },
		causalId: 'initialize-run',
		payload: { goalArtifact, draftArtifact, ...(selection ? { implementationSelection: selection } : {}) },
		now: runtime.now(),
	});
	runtime.runtimeStore.initializeRun(initial, initialEvent);
	return runtime.transition(initial, {
		to: 'SPEC_DRAFTING',
		eventType: 'DRAFT_CREATED',
		causalId: 'create-initial-draft',
		updates: {},
		payload: { draftArtifact },
	});
}
