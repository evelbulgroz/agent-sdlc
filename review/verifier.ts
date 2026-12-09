import { execFileSync } from 'node:child_process';
import type { HostProfile, HostVerifyConfig } from '../host/host-profile.ts';
import { runHostVerify } from '../host/verify-runner.ts';
import { mapCandidatePackages, type CandidateCoverageReason } from '../host/candidate-coverage.ts';
import { captureCandidateInventory, CandidateInventoryError } from '../execution/candidate-inventory.ts';
import type { RunPreparationResult } from '../execution/verification-preparation.ts';
import {
	sha256,
	validatePreflightBinding,
	validateRunId,
	type FailurePacketRecord,
	type PreflightBindingRecord,
} from '../policy/contracts.ts';
import {
	buildFailurePacket,
	failureReferencesAuthorizedPackage,
	isEnvironmentFailure,
} from './failure-packet.ts';
import { boundTestFailure, validIntegrationDiagnostics, type BoundTestFailure } from './integration-diagnostics.ts';
import { sanitize } from '@evelbulgroz/model-usage-govenor/sanitize-failure-text';

export interface VerifierArtifactStoreLike {
	writeJson(prefix: string, payload: unknown): string;
}

export type VerifierExecCliFn = (
	command: string,
	args: readonly string[],
	options: {
		cwd: string;
		encoding: 'utf8';
		stdio: ['ignore', 'pipe', 'pipe'];
		env?: NodeJS.ProcessEnv;
	},
) => unknown;

export interface PreflightFailResult {
	status: 'FAIL';
	exitCode: number;
	failurePacket: Readonly<FailurePacketRecord>;
	/** Full redacted output for control predicates, before snippet selection or artifact capping. */
	sanitizedOutput: string;
	outputArtifact: string | null;
	/** Sanitized, size-capped full verifier output; the failure packet keeps only snippets. */
	rawOutputArtifact?: string | null;
	repairable?: boolean;
	/** Closed host diagnostics. Absent when the result file omitted a valid object. */
	integrationDiagnostics?: Record<string, unknown>;
	boundTestFailure?: Readonly<BoundTestFailure>;
	candidateVerification?: { reason: CandidateCoverageReason | 'CANDIDATE_CHANGED'; candidateTreeSha: string; unverifiedPaths: readonly string[] };
}

const RAW_OUTPUT_CAP = 65_536;

export interface PreflightPassResult {
	status: 'PASS';
	binding: Readonly<PreflightBindingRecord>;
	preflightResult: Record<string, unknown>;
	preflightResultHash: string;
	commitSha?: string;
	treeSha?: string | null;
}

export type PreflightVerifierResult = PreflightFailResult | PreflightPassResult;

export function verifyPreflightEvidence({
	baseCommitSha,
	targetTreeSha,
	command,
	preflightResultHash,
	status,
	canonical,
}: {
	baseCommitSha: unknown;
	targetTreeSha: unknown;
	command: unknown;
	preflightResultHash: unknown;
	status: unknown;
	canonical: unknown;
}): Readonly<PreflightBindingRecord> {
	return validatePreflightBinding({
		baseCommitSha,
		targetTreeSha,
		command,
		preflightResultHash,
		status,
		canonical,
	});
}

function failResult({
	artifactStore,
	failurePacket,
	exitCode,
	repairable,
	rawOutput,
	integrationDiagnostics = null,
	candidateVerification,
	boundFailure,
}: {
	artifactStore?: VerifierArtifactStoreLike | null;
	failurePacket: Readonly<FailurePacketRecord>;
	exitCode: number;
	repairable?: boolean;
	rawOutput?: unknown;
	integrationDiagnostics?: Record<string, unknown> | null;
	candidateVerification?: PreflightFailResult['candidateVerification'];
	boundFailure?: Readonly<BoundTestFailure> | null;
}): PreflightFailResult {
	const rawText = typeof rawOutput === 'string' ? rawOutput : '';
	const sanitizedOutput = sanitize(rawOutput ?? failurePacket.sanitizedOutput);
	return {
		status: 'FAIL',
		exitCode,
		failurePacket,
		sanitizedOutput,
		outputArtifact: artifactStore ? artifactStore.writeJson('failure-packet', failurePacket) : null,
		rawOutputArtifact:
			artifactStore && rawText.length > 0
				? artifactStore.writeJson('failure-raw-output', {
						failedCommand: failurePacket.failedCommand,
						output: sanitizedOutput.slice(-RAW_OUTPUT_CAP),
					})
				: null,
		...(repairable !== undefined ? { repairable } : {}),
		...(integrationDiagnostics ? { integrationDiagnostics } : {}),
		...(boundFailure ? { boundTestFailure: boundFailure } : {}),
		...(candidateVerification ? { candidateVerification } : {}),
	};
}

/**
 * Runs the host verify command via `runHostVerify`, validates status, canonical,
 * base, and `headField`, and binds the evidence. Shared by the worktree and
 * committed-tree verifiers; `expectedHeadSha` and `headLabel` only differ in the
 * head mismatch message.
 */
async function runPreflightAndBind({
	runId,
	generation,
	worktreeDir,
	rootDir,
	profile,
	verify,
	baseCommitSha,
	bindingTreeSha,
	expectedHeadSha,
	headLabel,
	targetPaths,
	artifactStore,
	execCli,
	prepare,
	candidateContext,
}: {
	runId: string;
	generation: number;
	worktreeDir: string;
	rootDir?: string;
	profile?: HostProfile;
	verify?: HostVerifyConfig;
	baseCommitSha: string;
	bindingTreeSha: string;
	expectedHeadSha: string;
	headLabel: string;
	targetPaths: readonly string[];
	artifactStore?: VerifierArtifactStoreLike | null;
	execCli: VerifierExecCliFn;
	prepare?: () => RunPreparationResult;
	candidateContext?: {
		candidateWorkspace?: readonly { readonly path: string; readonly packageId: string }[];
		allowedPackages: readonly string[];
		candidateCoverage?: HostVerifyConfig['coverage'];
	};
}): Promise<PreflightVerifierResult> {
	const prepared = prepare?.();
	if (prepared && !prepared.ok) {
		const failurePacket = buildFailurePacket({
			runId,
			generation,
			failedCommand: `verification-preparation:${prepared.evidence?.failure?.stepId ?? 'unknown'}:${String(prepared.reason)}`,
			exitCode: 1,
			output: prepared.output,
			targetPaths,
			baseCommitSha,
		});
		return failResult({ artifactStore, failurePacket, exitCode: 1, rawOutput: prepared.output });
	}
	const candidateFailure = (reason: CandidateCoverageReason | 'CANDIDATE_CHANGED', paths: readonly string[]): PreflightFailResult => {
		const diagnostic = { reason, candidateTreeSha: bindingTreeSha, unverifiedPaths: [...new Set(paths)].sort() };
		const failurePacket = buildFailurePacket({
			runId, generation, failedCommand: 'candidate-verification', exitCode: 1,
			output: `Candidate verification failed: ${reason}`, targetPaths, baseCommitSha,
		});
		return failResult({ artifactStore, failurePacket, exitCode: 1, candidateVerification: diagnostic });
	};
	let candidateCoverageContext: Parameters<typeof runHostVerify>[0]['candidateCoverageContext'];
	if (candidateContext) {
		try {
			const inventory = captureCandidateInventory({ worktreeDir, baseCommitSha, targetTreeSha: bindingTreeSha });
			if (inventory.changedPaths.length && !candidateContext.candidateWorkspace) {
				return candidateFailure('PACKAGE_COVERAGE_MISSING', inventory.changedPaths);
			}
			candidateCoverageContext = {
				candidateTreeSha: inventory.candidateTreeSha,
				...mapCandidatePackages({ changedPaths: inventory.changedPaths,
					candidateWorkspace: candidateContext.candidateWorkspace ?? [],
					allowedPackages: candidateContext.allowedPackages, allowedPathPrefixes: targetPaths }),
			};
		} catch (error: unknown) {
			return candidateFailure(error instanceof CandidateInventoryError ? error.reason : 'CANDIDATE_IDENTITY_MISSING',
				error instanceof CandidateInventoryError ? error.paths : []);
		}
	}
	const outcome = await runHostVerify({
		worktreeDir,
		rootDir,
		profile,
		verify,
		baseSha: baseCommitSha,
		expectedBase: baseCommitSha,
		expectedHead: expectedHeadSha,
		headLabel,
		execCli,
		candidateCoverageContext,
		committedVerification: !candidateContext,
		expectedCandidateCoverage: candidateContext?.candidateCoverage,
	});

	if (!outcome.ok) {
		const failurePacket = buildFailurePacket({
			runId,
			generation,
			failedCommand: outcome.command,
			exitCode: outcome.exitCode,
			output: outcome.output,
			targetPaths,
			baseCommitSha,
		});
		const integrationDiagnostics = validIntegrationDiagnostics(outcome.preflightResult);
		if (outcome.candidateVerification) {
			return candidateFailure(outcome.candidateVerification.reason, outcome.candidateVerification.unverifiedPaths);
		}
		if (outcome.processFailed) {
			let boundFailure: Readonly<BoundTestFailure> | null = null;
			const receipt = outcome.preflightResult;
			if (candidateContext && outcome.freshResult && outcome.completedExitCode !== undefined &&
				receipt?.status === 'FAIL' && receipt.canonical === false &&
				(receipt.exitCode === undefined || receipt.exitCode === outcome.completedExitCode) &&
				(receipt.base === undefined || receipt.base === baseCommitSha) &&
				(receipt[verify?.headField ?? profile?.verify.headField ?? 'gitHeadSha'] === undefined ||
					receipt[verify?.headField ?? profile?.verify.headField ?? 'gitHeadSha'] === expectedHeadSha)) {
				try {
					captureCandidateInventory({ worktreeDir, baseCommitSha, targetTreeSha: bindingTreeSha });
					boundFailure = boundTestFailure(integrationDiagnostics, {
						candidateTreeSha: bindingTreeSha, failedArgv: outcome.argv,
						exitCode: outcome.completedExitCode, signal: null,
						infrastructureFailure: failurePacket.classification === 'infrastructure_failure' ||
							isEnvironmentFailure(failurePacket.sanitizedOutput),
					});
				} catch {
					boundFailure = null;
				}
			}
			return failResult({
				artifactStore,
				failurePacket,
				exitCode: outcome.exitCode,
				rawOutput: outcome.output,
				integrationDiagnostics,
				boundFailure,
				repairable:
					!isEnvironmentFailure(failurePacket.sanitizedOutput) &&
					failureReferencesAuthorizedPackage({
						output: failurePacket.sanitizedOutput,
						targetPaths,
					}),
			});
		}
		return failResult({
			artifactStore,
			failurePacket,
			exitCode: outcome.exitCode,
			rawOutput: outcome.output,
			integrationDiagnostics,
		});
	}

	if (candidateContext) {
		try {
			captureCandidateInventory({ worktreeDir, baseCommitSha, targetTreeSha: bindingTreeSha });
		} catch (error: unknown) {
			return candidateFailure('CANDIDATE_CHANGED', error instanceof CandidateInventoryError ? error.paths : []);
		}
	}
	const preflightResult = outcome.preflightResult;
	const preflightResultHash = artifactStore
		? artifactStore.writeJson('preflight-result', preflightResult)
		: sha256(preflightResult);

	const binding = verifyPreflightEvidence({
		baseCommitSha,
		targetTreeSha: bindingTreeSha,
		command: outcome.command,
		preflightResultHash,
		status: 'OK',
		canonical: true,
	});

	return {
		status: 'PASS',
		binding,
		preflightResult,
		preflightResultHash,
	};
}

export async function executePreflightVerifier({
	runId,
	generation = 0,
	worktreeDir,
	rootDir,
	profile,
	verify,
	baseCommitSha,
	targetTreeSha,
	targetPaths = [],
	artifactStore,
	execCli = execFileSync,
	prepare,
	candidateWorkspace,
	allowedPackages = [],
	candidateCoverage,
}: {
	runId: string;
	generation?: number;
	worktreeDir: string;
	rootDir?: string;
	profile?: HostProfile;
	verify?: HostVerifyConfig;
	baseCommitSha: string;
	targetTreeSha: string;
	targetPaths?: readonly string[];
	artifactStore?: VerifierArtifactStoreLike | null;
	execCli?: VerifierExecCliFn;
	/** Prerequisite-build gate run immediately before the host verify command. */
	prepare?: () => RunPreparationResult;
	candidateWorkspace?: readonly { readonly path: string; readonly packageId: string }[];
	allowedPackages?: readonly string[];
	candidateCoverage?: HostVerifyConfig['coverage'];
}): Promise<PreflightVerifierResult> {
	validateRunId(runId);
	return runPreflightAndBind({
		runId,
		generation,
		worktreeDir,
		rootDir,
		profile,
		verify,
		baseCommitSha,
		bindingTreeSha: targetTreeSha,
		expectedHeadSha: baseCommitSha,
		headLabel: 'authorized base',
		targetPaths,
		artifactStore,
		execCli,
		prepare,
		candidateContext: { candidateWorkspace, allowedPackages, candidateCoverage },
	});
}

export async function executeCommittedPreflightVerifier({
	runId,
	generation = 0,
	worktreeDir,
	rootDir,
	profile,
	verify,
	baseCommitSha,
	commitSha,
	targetTreeSha,
	targetPaths = [],
	artifactStore,
	execCli = execFileSync,
	gitCli = execFileSync,
	prepare,
}: {
	runId: string;
	generation?: number;
	worktreeDir: string;
	rootDir?: string;
	profile?: HostProfile;
	verify?: HostVerifyConfig;
	baseCommitSha: string;
	commitSha?: string | null;
	targetTreeSha?: string | null;
	targetPaths?: readonly string[];
	artifactStore?: VerifierArtifactStoreLike | null;
	execCli?: VerifierExecCliFn;
	/** Prerequisite-build gate run immediately before the host verify command. */
	prepare?: () => RunPreparationResult;
	gitCli?: VerifierExecCliFn;
}): Promise<PreflightVerifierResult> {
	validateRunId(runId);
	const gitFailure = (failedCommand: string, output: string): PreflightFailResult => {
		const failurePacket = buildFailurePacket({
			runId,
			generation,
			failedCommand,
			exitCode: 1,
			output,
			targetPaths,
			baseCommitSha,
		});
		return failResult({ artifactStore, failurePacket, exitCode: 1 });
	};
	const git = (args: readonly string[]): string =>
		String(
			gitCli('git', args, {
				cwd: worktreeDir,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			}) ?? '',
		);

	// 1. Verify worktree is clean after commit
	let isClean = false;
	try {
		isClean = git(['status', '--porcelain']).trim().length === 0;
	} catch {
		isClean = false;
	}
	if (!isClean) {
		return gitFailure('git status --porcelain', 'Worktree is dirty after commit execution');
	}

	// 2. Resolve commitSha and treeSha from git
	let actualCommitSha = commitSha ?? '';
	let actualTreeSha: string | null = null;
	try {
		actualCommitSha = git(['rev-parse', 'HEAD']).trim();
		actualTreeSha = git(['rev-parse', 'HEAD^{tree}']).trim();
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return gitFailure('git rev-parse HEAD', `Failed to inspect git commit HEAD: ${message}`);
	}

	// 3. Verify committed tree SHA matches targetTreeSha (ensure hooks didn't modify files)
	if (targetTreeSha && actualTreeSha !== targetTreeSha) {
		return gitFailure(
			'git rev-parse HEAD^{tree}',
			`Committed tree SHA '${actualTreeSha}' does not match expected target tree SHA '${targetTreeSha}'`,
		);
	}

	// 4. Run preflight
	const result = await runPreflightAndBind({
		runId,
		generation,
		worktreeDir,
		rootDir,
		profile,
		verify,
		baseCommitSha,
		bindingTreeSha: actualTreeSha ?? targetTreeSha ?? '',
		expectedHeadSha: actualCommitSha,
		headLabel: 'committed HEAD',
		targetPaths,
		artifactStore,
		execCli,
		prepare,
	});
	if (result.status !== 'PASS') return result;
	return { ...result, commitSha: actualCommitSha, treeSha: actualTreeSha };
}
