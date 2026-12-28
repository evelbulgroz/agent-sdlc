import fs from 'node:fs';
import path from 'node:path';
import { archiveCompletedLedgerRuns } from '../../persistence/ledger-archive.ts';
import { sweepRuns } from '../../persistence/run-archive.ts';
import { REPOSITORY_ROOT } from '../../persistence/run-paths.ts';
import { SdlcError } from '../../policy/errors.ts';
import { isTestFilePath, sha256 } from '../../policy/contracts/primitives.ts';
import { measureSpecPrompt } from '../../review/critic-prompt.ts';
import {
	buildReliabilityReport,
	compareReliabilityRoutes,
	evaluateCanaryEligibility,
	qualifyCanaryRun,
	replayReliabilityCorpus,
} from '../../policy/reliability.ts';
import { evaluateTaskReadiness } from '../../policy/task-planner.ts';
import { RoleRegistry } from '../../roles/role-registry.ts';
import { evaluateAcceptanceCriteriaQuality } from '../../workflow/acceptance-criteria.ts';
import type { GitCliFn } from '../../workflow/git-manager.ts';
import {
	evaluateCompleteness,
	parseSpecification,
} from '../../workflow/specification.ts';
import { resolveImplementationRouteCapability } from '../../host/implementation-route-capability.ts';
import { type ParsedArguments, requiredValue } from '../arguments.ts';
import { pinnedPlanReadiness } from '../pinned-plan-readiness.ts';
import { loadStartObligations } from '../product-obligations-file.ts';
import { resolveGoalText, resolveTaskManifest } from '../run-context.ts';

export interface PruneRunsOptions {
	rootDir?: string;
	dryRun?: boolean;
	now?: number;
	gitCli?: GitCliFn;
}

export async function pruneRuns(
	parsedOrOptions: ParsedArguments | PruneRunsOptions = {},
	maybeOptions: PruneRunsOptions = {},
): Promise<Record<string, unknown>> {
	const hasParsed =
		'booleans' in parsedOrOptions && parsedOrOptions.booleans instanceof Set;
	const parsed = hasParsed ? (parsedOrOptions as ParsedArguments) : null;
	const options = hasParsed ? maybeOptions : (parsedOrOptions as PruneRunsOptions);
	const rootDir = options?.rootDir ?? REPOSITORY_ROOT;
	const dryRun = Boolean(parsed?.booleans?.has('--dry-run') || options?.dryRun);

	const sweep = sweepRuns({
		rootDir,
		now: options?.now,
		dryRun,
		gitCli: options?.gitCli,
	});
	const ledger = dryRun
		? { archived: [] as string[], freedTokens: 0, freedCalls: 0, freedCostMicrousd: 0 }
		: archiveCompletedLedgerRuns(rootDir);

	const message = `${dryRun ? '[dry-run] ' : ''}Sweep: ${sweep.cleaned.length} cleaned, ${sweep.archived.length} archived, ${sweep.kept.length} kept, ${sweep.skipped.length} skipped. Model-usage ledgers archived: ${ledger.archived.length} (${ledger.freedTokens} tokens freed across ${ledger.freedCalls} calls).`;
	return {
		state: 'DONE',
		dryRun,
		cleaned: sweep.cleaned,
		archived: sweep.archived,
		kept: sweep.kept,
		skipped: sweep.skipped,
		deferred: sweep.deferred,
		archivedCount: ledger.archived.length,
		archivedRuns: ledger.archived,
		freedTokens: ledger.freedTokens,
		freedCalls: ledger.freedCalls,
		freedCostMicrousd: ledger.freedCostMicrousd,
		message,
	};
}

export function checkSpecRun(
	parsed: ParsedArguments,
	{ rootDir }: { rootDir: string },
) {
	const loaded = new RoleRegistry({ rootDir }).load();
	const goal = resolveGoalText(parsed, {
		rootDir,
		maxGoalBytes: loaded.workflow.limits.maxGoalBytes,
		command: 'check-spec',
	});
	const draft = parseSpecification(goal, { requireGoal: false });
	const completeness = evaluateCompleteness(draft);
	const acceptanceCriteriaQuality = evaluateAcceptanceCriteriaQuality(draft);
	const taskManifest = resolveTaskManifest(parsed, {
		rootDir,
		maxBytes: loaded.workflow.limits.maxGoalBytes,
	});
	const routeId = parsed.values.get('--implementation-route') ?? null;
	const pinnedRoute = routeId === null
		? null
		: pinnedPlanReadiness(resolveImplementationRouteCapability(rootDir, routeId).routeId, taskManifest);
	const taskReadiness =
		completeness.complete === true && acceptanceCriteriaQuality.complete === true
			? evaluateTaskReadiness({ draft, taskManifest, rootDir })
			: null;
	const obligationsFile = parsed.values.get('--obligations-file') ?? null;
	const admitted = obligationsFile && completeness.complete === true && acceptanceCriteriaQuality.complete === true
		? loadStartObligations({
			rootDir,
			draft,
			taskManifest,
			obligationsFile,
			goalFile: parsed.values.get('--goal-file') ?? null,
		})
		: null;
	const occupiedCases = admitted?.occupiedCases ?? [];
	const specPromptPacking = completeness.complete === true && acceptanceCriteriaQuality.complete === true
		? measureSpecPrompt(draft, rootDir, admitted?.document ? sha256(admitted.document) : undefined)
		: undefined;
	const oversizedImplementationFiles = scanOversizedImplementationFiles(rootDir, draft);
	return {
		ready:
			completeness.complete === true &&
			acceptanceCriteriaQuality.complete === true &&
			taskReadiness !== null &&
			specPromptPacking?.fits !== false &&
			occupiedCases.length === 0 &&
			(pinnedRoute?.findings.length ?? 0) === 0 &&
			oversizedImplementationFiles.every((entry) => entry.excused),
		completeness,
		acceptanceCriteriaQuality,
		taskReadiness,
		...(specPromptPacking ? { specPromptPacking } : {}),
		...(occupiedCases.length > 0 ? { productObligations: { occupiedCases } } : {}),
		oversizedImplementationFiles,
		...(pinnedRoute ? { pinnedRoute } : {}),
	};
}

export async function canaryStep(): Promise<never> {
	throw new SdlcError('INVALID_INPUT', 'canary step is retired');
}

export function canaryCheck(
	parsed: ParsedArguments,
	options: { rootDir: string },
): Record<string, unknown> {
	const checked = checkSpecRun(parsed, options);
	if (!checked.ready || !checked.taskReadiness) {
		return {
			schemaVersion: '1.0.0',
			status: 'CANARY_INELIGIBLE',
			eligible: false,
			violations: [{ dimension: 'specReadiness', actual: false, maximum: true }],
			spec: checked,
		};
	}
	return { ...evaluateCanaryEligibility(checked.taskReadiness), spec: checked };
}

export function reliabilityReport(
	parsed: ParsedArguments,
	{ rootDir }: { rootDir: string },
) {
	const runId = parsed.values.get('--run');
	return buildReliabilityReport({
		rootDir,
		runIds: runId ? [runId] : null,
	});
}

export async function qualifyCanaryCommand(
	parsed: ParsedArguments,
	options: { rootDir: string },
): Promise<Record<string, unknown>> {
	return qualifyCanaryRun({
		rootDir: options.rootDir,
		runId: requiredValue(parsed, '--run'),
	});
}

export function replayReliabilityCommand(
	_parsed: ParsedArguments,
	options: { rootDir?: string },
): Record<string, unknown> {
	return replayReliabilityCorpus(options);
}

export function compareReliabilityCommand(
	parsed: ParsedArguments,
	options: { rootDir: string },
): Record<string, unknown> {
	const selection = parsed.values.get('--run');
	return compareReliabilityRoutes({ rootDir: options.rootDir, runIds: selection?.split(',') ?? null });
}

const IMPLEMENTATION_FILE_CEILING = 24_576;
const PATH_TOKEN = /[A-Za-z0-9._/-]/;

function safeRelativePath(candidate: string): boolean {
	if (candidate.startsWith('/') || candidate.includes('\\') || candidate.includes('\0')) return false;
	return candidate.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function lineExcusesPath(line: string, filePath: string): boolean {
	if (!line.includes('at most 24576 bytes')) return false;
	let from = 0;
	while (from < line.length) {
		const index = line.indexOf(filePath, from);
		if (index < 0) return false;
		const before = index === 0 ? '' : line.charAt(index - 1);
		const after = line.charAt(index + filePath.length);
		const leftOpen = before.length === 0 || !PATH_TOKEN.test(before);
		const rightOpen = after.length === 0 || !PATH_TOKEN.test(after);
		if (leftOpen && rightOpen) return true;
		from = index + 1;
	}
	return false;
}

function readSurfaceStat(rootDir: string, surface: string): fs.Stats | null {
	let current = path.resolve(rootDir);
	const segments = surface.split('/');
	for (const [index, segment] of segments.entries()) {
		current = path.join(current, segment);
		const relative = path.relative(path.resolve(rootDir), current);
		if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) return null;
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(current);
		} catch {
			return null;
		}
		if (stat.isSymbolicLink()) return null;
		if (index < segments.length - 1) {
			if (!stat.isDirectory()) return null;
			continue;
		}
		return stat;
	}
	return null;
}

function scanOversizedImplementationFiles(
	rootDir: string,
	draft: { touchedSurfaces: readonly string[]; acceptanceCriteria: readonly string[] },
): Array<{ path: string; bytes: number; excused: boolean }> {
	const entries: Array<{ path: string; bytes: number; excused: boolean }> = [];
	for (const surface of draft.touchedSurfaces) {
		if (!safeRelativePath(surface) || isTestFilePath(surface)) continue;
		const absolute = path.resolve(rootDir, surface);
		const relative = path.relative(rootDir, absolute);
		if (relative.length === 0 || relative.startsWith('..') || path.isAbsolute(relative)) continue;
		const stat = readSurfaceStat(rootDir, surface);
		if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size <= IMPLEMENTATION_FILE_CEILING) continue;
		entries.push({
			path: surface,
			bytes: stat.size,
			excused: draft.acceptanceCriteria.some((line) => lineExcusesPath(line, surface)),
		});
	}
	entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
	return entries;
}
