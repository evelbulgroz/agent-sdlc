import { evaluateAcCoverageFromWorktree } from '../execution/ac-worktree-coverage.ts';
import { validateDraft, type RuntimeState } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { isTouchedTestFile } from '../review/critic-gate.ts';
import { checkFinalObligationEvidence } from './final-obligation-evidence.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import type { CheckpointQualityContext } from './quality-context.ts';
import { createRouteGitReader } from './route-base-tree.ts';
import { approvedInputHash } from './specification.ts';

export function readBoundedGitNames(runtime: WorkflowRuntimeLike, base: string, tree: string) {
	const names = new TextDecoder('utf-8', { fatal: true }).decode(createRouteGitReader(runtime.rootDir, runtime.gitCli)([
		'diff-tree', '--no-commit-id', '-r', '-z', '--name-only', '--no-ext-diff', '--no-textconv',
		'--no-renames', '--ignore-submodules=none', '-O/dev/null', base, tree, '--',
	], PACKET_MAX_BYTES));
	const paths = names ? names.slice(0, -1).split('\0') : [];
	if ((names && !names.endsWith('\0')) || paths.some(file => !ExactImplementationPathSchema.safeParse(file).success)) {
		throw new SdlcError('INVALID_CONTRACT', 'Pinned preflight change inventory is not canonical');
	}
	return paths;
}

// Each accepted slice closure holds the receipts of its own obligations; the final candidate is proven by all of them.
export function candidateReceiptHashes(runtime: WorkflowRuntimeLike, runId: string, context: CheckpointQualityContext): string[] {
	const { closure } = context;
	const earlier = (runtime.runtimeStore.quality?.listClosures(runId) ?? []).filter(other =>
		other.status === 'accepted' && other.binding.checkpointKind !== 'final' &&
		other.binding.approvedSpecHash === closure.binding.approvedSpecHash &&
		other.binding.taskPlanHash === closure.binding.taskPlanHash);
	return [...new Set([...earlier.flatMap(other => other.receiptHashes), ...closure.receiptHashes])];
}

export function evaluatePinnedPreflightCoverage(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>,
	context: CheckpointQualityContext, paths: readonly string[], allowedPathPrefixes: readonly string[],
) {
	const { closure, plan, worktreeDir } = context;
	const draft = validateDraft(runtime.artifactStore.readJson(snapshot.draftArtifact));
	if (approvedInputHash(draft, snapshot.taskManifestHash) !== closure.binding.approvedSpecHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned preflight draft differs from the approved specification');
	}
	const read = createRouteGitReader(runtime.rootDir, runtime.gitCli);
	const coverage = evaluateAcCoverageFromWorktree({
		draft, worktreeDir, allowedPathPrefixes, baseCommitSha: closure.binding.baseCommitSha,
		touchedTestFiles: paths.filter(isTouchedTestFile),
		gitCli: (_command, args) => read(args, PACKET_MAX_BYTES).toString('utf8'),
	});
	const failures = checkFinalObligationEvidence({
		acceptanceCriteria: draft.acceptanceCriteria,
		obligations: plan.evidenceObligations,
		receipts: candidateReceiptHashes(runtime, snapshot.runId, context).map(hash =>
			runtime.runtimeStore.quality?.getReceiptByHash(snapshot.runId, hash) ?? null),
	});
	return { coverage, failures, pass: coverage.pass === true && !failures.length };
}
