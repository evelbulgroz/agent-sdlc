import { z } from 'zod';
import {
	GIT_SHA,
	HASH_PATTERN,
	assertClosedContract,
	assertContractObject,
	contractNonEmptyString,
	contractOptionalHash,
	contractStringArray,
	failContract,
	validateRunId,
} from './primitives.ts';
import { RUNTIME_SCHEMA_VERSION } from './runtime-vocabulary.ts';
import { ExactImplementationPathSchema, ImplementationRouteIdSchema } from './implementation-declaration.ts';
export { ImplementationRouteIdSchema };
import {
	AuthorizedQualityPlanSchema,
	validateAuthorizedQualityPlan,
	type AuthorizedQualityPlan,
} from './quality-schema.ts';

export const AllowedOperationsSchema = z.object({
	editIsolatedWorktree: z.boolean(),
	runAllowlistedCommands: z.boolean(),
	createDetachedWorktree: z.boolean(),
	createBranch: z.boolean(),
	createLocalCommits: z.boolean(),
	push: z.boolean(),
	openPullRequest: z.boolean(),
	merge: z.boolean(),
	deploy: z.boolean(),
});
export type AllowedOperations = z.infer<typeof AllowedOperationsSchema>;

const CandidateWorkspaceSchema = z.array(z.strictObject({
	path: z.string().min(1).refine((value) => value === '.' || (!value.startsWith('/') &&
		!value.includes('\\') && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'))),
	packageId: z.string().min(1),
})).max(1024).superRefine((entries, ctx) => {
	if (new Set(entries.map((entry) => entry.path)).size !== entries.length ||
		new Set(entries.map((entry) => entry.packageId)).size !== entries.length ||
		entries.some((entry, index) => index > 0 && entries[index - 1].path >= entry.path)) {
		ctx.addIssue({ code: 'custom', message: 'candidate workspace paths and package ids must be unique and sorted by path' });
	}
});

const sortedUnique = (keys: readonly string[]) => keys.every((key, index) => index === 0 || keys[index - 1] < key);
export const ImplementationTransportSchema = z.enum(['api-call', 'cli-segment']);
export const ImplementationCredentialModeSchema = z.literal('dedicated-api-key');
export const ImplementationArtifactKindSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const ImplementationReadablePathsSchema = z.array(ExactImplementationPathSchema).max(1024).refine(sortedUnique).readonly();
export const ImplementationChecksSchema = z.array(z.strictObject({
	checkId: ImplementationRouteIdSchema, maxOutputBytes: z.number().int().positive(),
}).readonly()).max(1024).refine(items => sortedUnique(items.map(item => item.checkId))).readonly();
const dataScope = z.strictObject({
	readablePaths: ImplementationReadablePathsSchema,
	artifacts: z.array(z.strictObject({
		kind: ImplementationArtifactKindSchema, digest: z.string().regex(HASH_PATTERN),
	}).readonly()).max(1024).refine(items => sortedUnique(items.map(item => `${item.kind}:${item.digest}`))).readonly(),
	checks: ImplementationChecksSchema,
}).readonly();
const pinnedApproval = z.strictObject({
	schemaVersion: z.literal('2.0.0'),
	implementationRouteId: ImplementationRouteIdSchema,
	implementationTransport: ImplementationTransportSchema,
	implementationCostCeilingMicrousd: z.number().int().positive(),
	implementationDataScope: dataScope,
	implementationCredentialMode: ImplementationCredentialModeSchema,
});
const unpinnedApproval = z.strictObject({
	schemaVersion: z.literal('2.0.0'),
	implementationRouteId: z.null(),
});
const implementationApprovalSchema = z.union([pinnedApproval, unpinnedApproval]);
const routeKeys = Object.keys(pinnedApproval.shape).filter(key => key !== 'schemaVersion');

const commonAuthorization = z.strictObject({
	runId: z.string(),
	approvedSpecHash: z.string(),
	taskManifestHash: z.string().nullable(),
	approvedPlanPolicyHash: z.string(),
	/** Hash of the host's normalized verificationPreparation policy; absent when the host declares none. */
	preparationPolicyHash: z.string().optional(),
	candidateWorkspace: CandidateWorkspaceSchema.readonly().optional(),
	candidateCoverage: z.strictObject({ mode: z.enum(['all', 'reported']) }).optional(),
	repositoryId: z.string(),
	baseCommitSha: z.string(),
	allowedPackages: z.array(z.string()).readonly(),
	allowedPathPrefixes: z.array(z.string()).readonly(),
	allowedOperations: AllowedOperationsSchema,
	targetBranch: z.string().nullable(),
	maxSemanticRepairs: z.number().int().min(0).max(2),
	qualityPlan: AuthorizedQualityPlanSchema.optional(),
	modelUsageProfile: z.string(),
	expiresAt: z.string(),
	approvedAt: z.string(),
	approvalMethod: z.string(),
});
export const RunAuthorizationRecordSchema = z.union([
	commonAuthorization.extend({ schemaVersion: z.literal(RUNTIME_SCHEMA_VERSION) }),
	commonAuthorization.extend(pinnedApproval.shape),
	commonAuthorization.extend(unpinnedApproval.shape),
]);
export type RunAuthorizationRecord = z.infer<typeof RunAuthorizationRecordSchema>;
export type RunAuthorization = RunAuthorizationRecord;
type ImplementationApproval = z.infer<typeof implementationApprovalSchema>;

export function implementationApprovalFields(auth: Readonly<RunAuthorizationRecord>): ImplementationApproval | null {
	if (auth.schemaVersion !== '2.0.0') return null;
	return implementationApprovalSchema.parse(Object.fromEntries(
		Object.entries(auth).filter(([key]) => key === 'schemaVersion' || routeKeys.includes(key)),
	));
}

export function decodeImplementationApproval(input: unknown): ImplementationApproval {
	const result = implementationApprovalSchema.safeParse(input);
	if (!result.success) failContract('Invalid route selection or data scope in runAuthorization');
	return result.data;
}

function authorizationVersion(input: Record<string, unknown>): ImplementationApproval | { schemaVersion: typeof RUNTIME_SCHEMA_VERSION } {
	if (input.schemaVersion === '2.0.0') {
		return decodeImplementationApproval(Object.fromEntries(
			Object.entries(input).filter(([key]) => key === 'schemaVersion' || routeKeys.includes(key)),
		));
	}
	if (input.schemaVersion !== RUNTIME_SCHEMA_VERSION) failContract('Unsupported runAuthorization schemaVersion');
	if (routeKeys.some(key => Object.hasOwn(input, key))) {
		failContract('Legacy runAuthorization cannot contain implementation route fields');
	}
	return { schemaVersion: RUNTIME_SCHEMA_VERSION };
}

export function validateRunAuthorization(input: unknown): Readonly<RunAuthorizationRecord> {
	const keys = [
		'schemaVersion',
		'runId',
		'approvedSpecHash',
		'approvedPlanPolicyHash',
		'preparationPolicyHash',
		'candidateWorkspace',
		'candidateCoverage',
		'taskManifestHash',
		'repositoryId',
		'baseCommitSha',
		'allowedPackages',
		'allowedPathPrefixes',
		'allowedOperations',
		'maxSemanticRepairs',
		'qualityPlan',
		'modelUsageProfile',
		'expiresAt',
		'approvedAt',
		'approvalMethod',
		'targetBranch',
		...routeKeys,
	];
	assertClosedContract(input, keys, 'runAuthorization');
	const version = authorizationVersion(input);
	const runId = validateRunId(input.runId);
	if (typeof input.approvedSpecHash !== 'string' || !HASH_PATTERN.test(input.approvedSpecHash)) {
		failContract('runAuthorization.approvedSpecHash is invalid');
	}
	const taskManifestHash = contractOptionalHash(
		input.taskManifestHash ?? null,
		'runAuthorization.taskManifestHash',
	);
	if (typeof input.approvedPlanPolicyHash !== 'string' || !HASH_PATTERN.test(input.approvedPlanPolicyHash)) {
		failContract('runAuthorization.approvedPlanPolicyHash is invalid');
	}
	const preparationPolicyHash = contractOptionalHash(
		input.preparationPolicyHash ?? null,
		'runAuthorization.preparationPolicyHash',
	);
	const candidateWorkspace = input.candidateWorkspace === undefined
		? undefined : CandidateWorkspaceSchema.parse(input.candidateWorkspace);
	const candidateCoverage = input.candidateCoverage === undefined ? undefined
		: z.strictObject({ mode: z.enum(['all', 'reported']) }).parse(input.candidateCoverage);
	if ((candidateWorkspace === undefined) !== (candidateCoverage === undefined)) {
		failContract('runAuthorization candidate workspace and coverage must be bound together');
	}
	const repositoryId = contractNonEmptyString(input.repositoryId, 'runAuthorization.repositoryId');
	if (typeof input.baseCommitSha !== 'string' || !GIT_SHA.test(input.baseCommitSha)) {
		failContract('runAuthorization.baseCommitSha must be a 40-character hex commit SHA');
	}
	const allowedPackages = contractStringArray(input.allowedPackages, 'runAuthorization.allowedPackages', {
		allowEmpty: false,
		maxItems: 64,
	});
	const allowedPathPrefixes = contractStringArray(
		input.allowedPathPrefixes,
		'runAuthorization.allowedPathPrefixes',
		{
			allowEmpty: false,
			maxItems: 64,
		},
	);
	const rawOps = assertContractObject(input.allowedOperations, 'runAuthorization.allowedOperations');
	const opKeys = [
		'editIsolatedWorktree',
		'runAllowlistedCommands',
		'createDetachedWorktree',
		'createBranch',
		'createLocalCommits',
		'push',
		'openPullRequest',
		'merge',
		'deploy',
	] as const;
	assertClosedContract(rawOps, opKeys, 'runAuthorization.allowedOperations');
	const allowedOpsRecord: Record<string, boolean> = {};
	for (const key of opKeys) {
		if (rawOps[key] !== undefined && typeof rawOps[key] !== 'boolean') {
			failContract(`runAuthorization.allowedOperations.${key} must be a boolean`);
		}
		allowedOpsRecord[key] = Boolean(rawOps[key]);
	}
	for (const forbidden of ['merge', 'deploy'] as const) {
		if (allowedOpsRecord[forbidden] === true) {
			failContract(`runAuthorization.allowedOperations.${forbidden} is forbidden`);
		}
	}
	for (const required of [
		'editIsolatedWorktree',
		'runAllowlistedCommands',
		'createDetachedWorktree',
	] as const) {
		if (allowedOpsRecord[required] !== true) {
			failContract(`runAuthorization.allowedOperations.${required} must be true`);
		}
	}
	if (allowedOpsRecord.createLocalCommits === true && allowedOpsRecord.createBranch !== true) {
		failContract('runAuthorization.allowedOperations.createLocalCommits requires createBranch: true');
	}
	if (allowedOpsRecord.push === true && allowedOpsRecord.createLocalCommits !== true) {
		failContract('runAuthorization.allowedOperations.push requires createLocalCommits: true');
	}
	if (allowedOpsRecord.openPullRequest === true && allowedOpsRecord.push !== true) {
		failContract('runAuthorization.allowedOperations.openPullRequest requires push: true');
	}
	let resolvedTargetBranch: string | null = null;
	if (input.targetBranch !== undefined && input.targetBranch !== null) {
		if (allowedOpsRecord.createBranch !== true) {
			failContract('runAuthorization.targetBranch requires allowedOperations.createBranch: true');
		}
		if (
			typeof input.targetBranch !== 'string' ||
			input.targetBranch.length === 0 ||
			input.targetBranch.length > 128 ||
			input.targetBranch.includes('..') ||
			input.targetBranch.startsWith('/') ||
			input.targetBranch.endsWith('/') ||
			input.targetBranch.endsWith('.lock')
		) {
			failContract('runAuthorization.targetBranch is not a valid branch name');
		}
		resolvedTargetBranch = input.targetBranch;
	} else if (allowedOpsRecord.createBranch === true) {
		resolvedTargetBranch = `agent-sdlc/${runId}`;
	}
	if (
		!Number.isSafeInteger(input.maxSemanticRepairs) ||
		(input.maxSemanticRepairs as number) < 0 ||
		(input.maxSemanticRepairs as number) > 2
	) {
		failContract('runAuthorization.maxSemanticRepairs must be an integer between 0 and 2');
	}
	const modelUsageProfile = contractNonEmptyString(
		input.modelUsageProfile,
		'runAuthorization.modelUsageProfile',
	);
	const qualityPlan: Readonly<AuthorizedQualityPlan> | undefined =
		input.qualityPlan === undefined ? undefined : validateAuthorizedQualityPlan(input.qualityPlan);
	for (const field of ['expiresAt', 'approvedAt'] as const) {
		const tsVal = input[field];
		if (typeof tsVal !== 'string' || Number.isNaN(Date.parse(tsVal))) {
			failContract(`runAuthorization.${field} must be an ISO timestamp`);
		}
	}
	const approvalMethod = contractNonEmptyString(input.approvalMethod, 'runAuthorization.approvalMethod');
	const opsUnknown: unknown = allowedOpsRecord;
	return Object.freeze({
		...version,
		runId,
		approvedSpecHash: input.approvedSpecHash,
		taskManifestHash,
		approvedPlanPolicyHash: input.approvedPlanPolicyHash,
		...(preparationPolicyHash ? { preparationPolicyHash } : {}),
		...(candidateWorkspace ? { candidateWorkspace: Object.freeze(candidateWorkspace.map((entry) => Object.freeze(entry))) } : {}),
		...(candidateCoverage ? { candidateCoverage: Object.freeze(candidateCoverage) } : {}),
		repositoryId,
		baseCommitSha: input.baseCommitSha,
		allowedPackages: Object.freeze([...allowedPackages]),
		allowedPathPrefixes: Object.freeze([...allowedPathPrefixes]),
		allowedOperations: Object.freeze(opsUnknown as AllowedOperations),
		targetBranch: resolvedTargetBranch,
		maxSemanticRepairs: input.maxSemanticRepairs as number,
		...(qualityPlan ? { qualityPlan } : {}),
		modelUsageProfile,
		expiresAt: input.expiresAt as string,
		approvedAt: input.approvedAt as string,
		approvalMethod,
	});
}
