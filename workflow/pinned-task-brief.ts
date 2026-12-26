import { createHash } from 'node:crypto';
import { citationRule } from '../execution/ac-author-feedback.ts';
import { implementationCompletionActionSchema } from '../execution/implementation-completion.ts';
import { resolveCommandPolicy } from '../host/command-policy.ts';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { sha256, validateDraft, type RuntimeState } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { evaluateAcceptanceCriteriaQuality } from './acceptance-criteria.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';
import { assertPinnedTaskCandidate, pinnedTaskPathReadable } from './pinned-task-candidate.ts';
import { readPinnedTaskContext, type PinnedTaskRuntime } from './pinned-task-context.ts';
import { createRouteGitReader, readRouteTreeEntry } from './route-base-tree.ts';
import { approvedInputHash } from './specification.ts';

type BriefBinding = {
	stateHash: string; taskId: string; parentTree: string; candidateTree: string; bindingDigest: string;
	secretPathsHash: string; parentSelectionDigest: string;
};
export type PinnedTaskBrief = Readonly<{ content: string; digest: string }>;
const briefBindings = new WeakMap<PinnedTaskBrief, string>();
type ScopedFile =
	| { path: string; state: 'absent' }
	| { path: string; state: 'text'; blobSha: string; byteLength: number };
export const COMPLETION_SENTENCE = 'Declare complete only when every file that must exist is present at its declared path in the candidate, every file that must be absent is absent, and every assigned check has been run by its check ID.';

function boundedJson(value: unknown): string {
	// Preserve non-NFC source bytes across governor prompt normalization.
	const content = JSON.stringify(value).replace(/[^\x00-\x7f]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
	if (Buffer.byteLength(content, 'utf8') > PACKET_MAX_BYTES) {
		throw new SdlcError('INPUT_OVERSIZED', 'The pinned task brief does not fit without dropping required context');
	}
	return content;
}

export function buildPinnedTaskBrief(
	runtime: PinnedTaskRuntime, snapshot: Readonly<RuntimeState>,
	{ taskId, candidateTree, contextPaths = [] }: {
		taskId: string; candidateTree: string; contextPaths?: readonly string[];
	},
): PinnedTaskBrief {
	const { artifactStore, rootDir, gitCli } = runtime;
	const { approval, state, plan, ref, task, slice, profile, capability, secretPaths, parentSelectionDigest } =
		readPinnedTaskContext(runtime, snapshot, taskId);
	const bindings = resolveFrozenRouteChecks(capability, resolveCommandPolicy(profile), approval, [task]);
	const checks = task.implementation.checkIds.map(checkId => {
		const binding = bindings.get(checkId);
		if (!binding) throw new SdlcError('POLICY_VIOLATION', 'Pinned task brief check is not registered');
		return { checkId, maxOutputBytes: binding.maxOutputBytes };
	});
	const draft = validateDraft(artifactStore.readJson(state.draftArtifact));
	if (state.draftHash !== approval.approvedSpecHash ||
		approvedInputHash(draft, state.taskManifestHash) !== approval.approvedSpecHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned task brief specification differs from the approved spec');
	}
	const edits = task.implementation.edits;
	const editModes = new Map(edits.map(({ path, mode }) => [path, mode]));
	const obligations = plan.evidenceObligations.filter(obligation => obligation.owner.kind === 'task'
		? obligation.owner.id === taskId
		: obligation.owner.id === slice.sliceId && [...obligation.implementationPaths, ...obligation.testCases.map(test => test.file)]
			.some(file => editModes.has(file)));
	const criteriaIds = new Set([...slice.acceptanceCriteria, ...(task.acceptanceCriteria ?? []), ...obligations.map(item => item.criterionId)]);
	const quality = evaluateAcceptanceCriteriaQuality(draft);
	const criteria = quality.parsed.filter(item => item.id !== null && criteriaIds.has(item.id));
	if (!quality.complete || criteria.length !== criteriaIds.size || obligations.some(item => item.caseId !== null &&
		!criteria.find(criterion => criterion.id === item.criterionId)?.cases.some(entry => entry.id === item.caseId))) {
		throw new SdlcError('INVALID_CONTRACT', 'Pinned task brief is missing a frozen acceptance criterion or case');
	}
	const acceptanceCriteria = criteria.map(item => draft.acceptanceCriteria[item.index]);
	if (!Array.isArray(contextPaths) || contextPaths.length > 64 ||
		contextPaths.some(file => !ExactImplementationPathSchema.safeParse(file).success ||
			!pinnedTaskPathReadable(approval, task, file, secretPaths))) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned task context paths must be exact and approved');
	}
	const files: ScopedFile[] = [];
	const brief = {
		schemaVersion: '1.0.0', runId: state.runId, runtimeRevision: state.runtimeRevision,
		taskId, title: task.title, sliceGoal: slice.goal,
		taskPlanHash: state.taskPlanHash, approvedSpecHash: approval.approvedSpecHash, bindingDigest: ref.digest,
		parentTree: task.parentTreeSha, candidateTree, predecessors: { tasks: task.dependsOn, slices: slice.dependsOn },
		specification: { goal: draft.goal, owningContext: draft.owningContext, nonGoals: draft.nonGoals,
			touchedSurfaces: draft.touchedSurfaces, invariantsAndConstraints: draft.invariantsAndConstraints,
			publicContractImpact: draft.publicContractImpact, failureDefenses: draft.failureDefenses,
			verificationPlan: draft.verificationPlan,
			assumptions: draft.assumptions, acceptanceCriteria },
		standingRules: { completion: COMPLETION_SENTENCE, citation: citationRule(acceptanceCriteria) },
		edits, checks, obligations, completionSchema: implementationCompletionActionSchema(), files,
	};
	let content = boundedJson(brief);
	assertPinnedTaskCandidate({ rootDir, gitCli, approval, secretPaths, task, candidateTree });
	const read = createRouteGitReader(rootDir, gitCli);
	for (const file of [...new Set([...editModes.keys(), ...contextPaths])].sort()) {
		let entry: ReturnType<typeof readRouteTreeEntry>;
		try {
			entry = readRouteTreeEntry(read, candidateTree, file);
		} catch (cause) {
			throw new SdlcError('POLICY_VIOLATION', 'Could not load approved pinned task context', { taskId }, { cause });
		}
		if (entry.kind === 'text') {
			assertAuthoritativeInputSafe(entry.content, 'Pinned task brief');
			files.push({
				path: file, state: 'text', blobSha: entry.blobSha,
				byteLength: Buffer.byteLength(entry.content, 'utf8'),
			});
		} else if (entry.kind === 'absent' && editModes.get(file) === 'create-text') {
			files.push({ path: file, state: 'absent' });
		} else {
			throw new SdlcError('POLICY_VIOLATION', 'Approved pinned task context is not bounded regular text', { taskId, kind: entry.kind });
		}
		content = boundedJson(brief);
	}
	assertAuthoritativeInputSafe(brief, 'Pinned task brief');
	const packed = Object.freeze({ content, digest: createHash('sha256').update(content, 'utf8').digest('hex') });
	const binding: BriefBinding = {
		stateHash: sha256(state), taskId, parentTree: task.parentTreeSha, candidateTree, bindingDigest: ref.digest,
		secretPathsHash: sha256(secretPaths), parentSelectionDigest,
	};
	briefBindings.set(packed, sha256(binding));
	return packed;
}

export function assertPinnedTaskBriefInRequest(
	brief: PinnedTaskBrief, binding: BriefBinding, request: { prompt: string; promptBlocks?: readonly string[] },
): void {
	if (!brief || briefBindings.get(brief) !== sha256(binding) ||
		(request.prompt !== brief.content && !request.promptBlocks?.includes(brief.content))) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned implementation request requires the complete current task brief');
	}
}
