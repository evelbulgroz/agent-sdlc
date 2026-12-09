import { sha256, validateRunId } from '../policy/contracts.ts';
import { IDENTIFIER_PATTERN, isTestFilePath } from '../policy/contracts/primitives.ts';
import { boundTestFailure, type BoundTestFailure } from '../review/integration-diagnostics.ts';
import { anyHighRiskPaths, isOraclePath } from '../review/review-generation.ts';

export interface PreflightRepairOwner {
	readonly taskId: string;
	readonly targetPackage: string;
	readonly authoredPaths?: readonly string[];
	readonly deliveryLayers?: readonly string[];
	readonly highRisk?: boolean;
}

export interface PreflightRepairCardInput {
	readonly runId: string;
	readonly runtimeRevision: number;
	readonly candidateTreeSha: string;
	readonly failedArgv: readonly string[];
	readonly diagnostic: Readonly<BoundTestFailure>;
	readonly failureArtifactHash: string;
	readonly tasks: readonly PreflightRepairOwner[];
	readonly allowedPackages: readonly string[];
	readonly allowedPathPrefixes: readonly string[];
	readonly protectedPaths: readonly string[];
	readonly highRiskPaths: readonly string[];
	readonly allowedOperations: {
		readonly editIsolatedWorktree: boolean;
		readonly createDetachedWorktree: boolean;
		readonly runAllowlistedCommands: boolean;
	};
	readonly runRemaining: number | null;
	readonly taskRemaining: number | null;
}

export interface PreflightRepairBinding {
	readonly runId: string;
	readonly runtimeRevision: number;
	readonly candidateTreeSha: string;
	readonly failedArgv: readonly string[];
	readonly diagnostic: Readonly<BoundTestFailure>;
	readonly failureArtifactHash: string;
	readonly taskId: string;
	readonly editablePaths: readonly string[];
	readonly runRemaining: number;
	readonly taskRemaining: number;
}

export interface PreflightRepairCard {
	readonly binding: Readonly<PreflightRepairBinding>;
	readonly bindingHash: string;
}

function inside(file: string, prefix: string): boolean {
	const root = prefix.replace(/\/+$/, '');
	return root === '.' || file === root || file.startsWith(`${root}/`);
}

function testPath(file: string): boolean {
	return isTestFilePath(file) || isOraclePath(file) ||
		file.split('/').some((part) => /^(?:__tests__|tests?|specs?|__fixtures__)$/i.test(part));
}

function protectedPath(file: string, entry: string): boolean {
	return entry.startsWith('*') ? file.endsWith(entry.slice(1)) : inside(file, entry);
}

export function makePreflightRepairCard(input: PreflightRepairCardInput): PreflightRepairCard | null {
	try {
		validateRunId(input.runId);
		if (!Number.isSafeInteger(input.runtimeRevision) || input.runtimeRevision < 0 ||
			!/^[a-f0-9]{64}$/.test(input.failureArtifactHash) ||
			!Number.isSafeInteger(input.runRemaining) || input.runRemaining === null || input.runRemaining < 1 ||
			!Number.isSafeInteger(input.taskRemaining) || input.taskRemaining === null || input.taskRemaining < 1 ||
			!input.allowedOperations.editIsolatedWorktree || !input.allowedOperations.createDetachedWorktree ||
			!input.allowedOperations.runAllowlistedCommands) return null;
		const diagnostic = boundTestFailure({ schemaVersion: '1', testFailure: input.diagnostic }, {
			candidateTreeSha: input.candidateTreeSha, failedArgv: input.failedArgv,
			exitCode: 1, signal: null, infrastructureFailure: false,
		});
		if (!diagnostic || diagnostic.paths.some((file) => testPath(file) ||
			!input.allowedPathPrefixes.some((prefix) => inside(file, prefix)) ||
			input.protectedPaths.some((prefix) => protectedPath(file, prefix)) ||
			input.highRiskPaths.some((prefix) => inside(file, prefix)))) return null;
		const implementations = input.tasks.filter((task) =>
			task.deliveryLayers?.some((layer) => layer !== 'documentation') && task.authoredPaths?.length);
		const owners = diagnostic.paths.map((file) => implementations.filter((task) =>
			inside(file, task.targetPackage) && task.authoredPaths?.some((entry) => inside(file, entry))));
		if (owners.some((owner) => owner.length !== 1)) return null;
		const owner = owners[0]?.[0];
		if (!owner || owner.highRisk || !input.allowedPackages.includes(owner.targetPackage) ||
			owners.some((items) => items[0]?.taskId !== owner.taskId)) return null;
		const binding: PreflightRepairBinding = Object.freeze({
			runId: input.runId, runtimeRevision: input.runtimeRevision, candidateTreeSha: input.candidateTreeSha,
			failedArgv: Object.freeze([...input.failedArgv]), diagnostic,
			failureArtifactHash: input.failureArtifactHash, taskId: owner.taskId,
			editablePaths: Object.freeze([...diagnostic.paths]),
			runRemaining: input.runRemaining, taskRemaining: input.taskRemaining,
		});
		return Object.freeze({ binding, bindingHash: sha256(binding) });
	} catch {
		return null;
	}
}

export function parsePreflightRepairReply(
	card: PreflightRepairCard,
	response: unknown,
): 'approve-preflight-repair' | 'stop' | null {
	if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
	const record = response as Record<string, unknown>;
	if (Object.keys(record).sort().join(',') !== 'action,bindingHash' ||
		record.bindingHash !== card.bindingHash || sha256(card.binding) !== card.bindingHash) return null;
	return record.action === 'approve-preflight-repair' || record.action === 'stop' ? record.action : null;
}

export function readPreflightRepairCard(
	state: {
		state?: string | null; blockedReason?: string | null; runId?: string | null;
		runtimeRevision?: number | null; targetTreeSha?: string | null; pendingInterruptId?: string | null;
		lastError?: { metadata?: Record<string, unknown> | null } | null;
	} | null | undefined,
	authorization: { allowedPathPrefixes?: readonly string[] | null } | null | undefined,
	highRiskPaths?: readonly string[] | null,
): PreflightRepairCard | null {
	try {
		const metadata = state?.lastError?.metadata;
		const raw = metadata?.preflightRepairCard;
		if (state?.state !== 'ESCALATED' || state.blockedReason !== 'PREFLIGHT_SEMANTIC_REPAIR_PENDING' ||
			state.pendingInterruptId || metadata?.preflightRepairConsumed === true ||
			!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
		const card = raw as PreflightRepairCard;
		const binding = card.binding;
		if (!binding || typeof binding !== 'object' || Array.isArray(binding) ||
			Object.keys(card).sort().join(',') !== 'binding,bindingHash' ||
			Object.keys(binding).sort().join(',') !==
				'candidateTreeSha,diagnostic,editablePaths,failedArgv,failureArtifactHash,runId,runRemaining,runtimeRevision,taskId,taskRemaining' ||
			card.bindingHash !== sha256(binding) || binding.runId !== state.runId ||
			binding.runtimeRevision !== state.runtimeRevision || binding.candidateTreeSha !== state.targetTreeSha ||
			binding.failureArtifactHash !== metadata?.failurePacketArtifact ||
			!/^[a-f0-9]{64}$/.test(binding.failureArtifactHash) ||
			typeof binding.taskId !== 'string' || !IDENTIFIER_PATTERN.test(binding.taskId) ||
			!Number.isSafeInteger(binding.runRemaining) || binding.runRemaining < 1 ||
			!Number.isSafeInteger(binding.taskRemaining) || binding.taskRemaining < 1) return null;
		validateRunId(binding.runId);
		const diagnostic = boundTestFailure({ schemaVersion: '1', testFailure: binding.diagnostic }, {
			candidateTreeSha: binding.candidateTreeSha, failedArgv: binding.failedArgv,
			exitCode: 1, signal: null, infrastructureFailure: false,
		});
		if (!diagnostic || !Array.isArray(binding.editablePaths) ||
			JSON.stringify(binding.editablePaths) !== JSON.stringify(diagnostic.paths) ||
			diagnostic.paths.some((file) => testPath(file) ||
				!authorization?.allowedPathPrefixes?.some((prefix) => inside(file, prefix)) ||
				(highRiskPaths ? highRiskPaths.some((prefix) => inside(file, prefix)) : anyHighRiskPaths([file])))) return null;
		return card;
	} catch {
		return null;
	}
}
