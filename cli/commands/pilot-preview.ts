import { execFileSync } from 'node:child_process';
import { bindPilotBaseBrief, buildPilotBaseBrief } from '../../execution/pilot-base-brief.ts';
import { deriveScopeFromDraft } from '../../policy/authorization.ts';
import type { TaskManifest } from '../../policy/contracts.ts';
import { sha256 } from '../../policy/contracts/primitives.ts';
import { SdlcError } from '../../policy/errors.ts';
import { hashPilotPlanningManifest } from '../../policy/pilot-planning-manifest.ts';
import { evaluatePolicyGate } from '../../policy/policy-gate.ts';
import { planTaskDag } from '../../policy/task-planner.ts';
import type { GitCliFn } from '../../workflow/git-manager.ts';
import { type parseSpecification, taskManifestHash } from '../../workflow/specification.ts';
import { type ParsedArguments, requiredValue } from '../arguments.ts';
import type { StartObligationsLoad } from '../product-obligations-file.ts';

export function pilotPreviewBase(
	parsed: ParsedArguments,
	rootDir: string,
	gitCli: GitCliFn = execFileSync,
): string | null {
	if (!parsed.booleans.has('--pilot-preview')) {
		if (parsed.values.has('--pilot-base-commit')) {
			throw new SdlcError('INVALID_INPUT', '--pilot-base-commit requires --pilot-preview');
		}
		return null;
	}
	if (!parsed.booleans.has('--json')) {
		throw new SdlcError('INVALID_INPUT', '--pilot-preview requires --json');
	}
	for (const flag of ['--goal-file', '--task-plan-file', '--obligations-file']) requiredValue(parsed, flag);
	const base = requiredValue(parsed, '--pilot-base-commit');
	if (!/^[a-f0-9]{40}$/.test(base)) {
		throw new SdlcError('INVALID_INPUT', '--pilot-base-commit must be a full lowercase commit SHA');
	}
	const git = (args: string[]) => String(gitCli('git', ['--no-optional-locks', ...args], {
		cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000,
	})).trim();
	let prefix: string;
	let head: string;
	let changes: string;
	try {
		prefix = git(['rev-parse', '--show-prefix']);
		head = git(['rev-parse', '--verify', 'HEAD^{commit}']);
		changes = git(['status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none']);
	} catch (error: unknown) {
		throw new SdlcError('INVALID_INPUT', 'Could not verify the pilot preview checkout', {}, { cause: error });
	}
	if (prefix !== '' || head !== base || changes !== '') {
		throw new SdlcError('INVALID_INPUT', 'Pilot preview requires a clean repository root checked out at --pilot-base-commit');
	}
	return base;
}

export function buildPilotPreview({
	rootDir, baseCommitSha, draft, taskManifest, admitted,
}: {
	rootDir: string;
	baseCommitSha: string;
	draft: ReturnType<typeof parseSpecification>;
	taskManifest: Readonly<TaskManifest> | null;
	admitted: StartObligationsLoad | null;
}) {
	if (!taskManifest || !admitted?.document || !admitted.qualityPlan) {
		throw new SdlcError('INVALID_INPUT', 'Pilot preview requires a task manifest and admitted product obligations');
	}
	const scope = deriveScopeFromDraft(draft, taskManifest, { rootDir });
	const authorization = {
		...scope,
		runId: '2000-01-01-pilot-preview',
		baseCommitSha,
		taskManifestHash: taskManifestHash(taskManifest),
		qualityPlan: admitted.qualityPlan,
	};
	const taskPlan = planTaskDag({ rootDir, draft, taskManifest, authorization, now: '2000-01-01T00:00:00.000Z' });
	evaluatePolicyGate({ rootDir, taskPlan, authorization });
	const brief = buildPilotBaseBrief(draft, taskPlan, sha256(admitted.document));
	const manifest = bindPilotBaseBrief(brief, scope);
	return { manifest, planningManifestHash: hashPilotPlanningManifest(manifest) };
}
