import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { COMMAND_MAX_BUFFER_BYTES } from '../execution/tool-commands.ts';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { validateCandidateCoverage, type CandidateCoverageResult } from './candidate-coverage.ts';
import { receiptChanged, receiptIdentity } from './verify-receipt-freshness.ts';
import {
	DEFAULT_VERIFY_HEAD_FIELD,
	DEFAULT_VERIFY_REQUIRE,
	HOST_PROFILE_RELATIVE_PATH,
	loadHostProfile,
	type HostProfile,
	type HostVerifyConfig,
} from './host-profile.ts';

export type VerifyExecCliFn = (
	command: string,
	args: readonly string[],
	options: {
		cwd: string;
		encoding: 'utf8';
		stdio: ['ignore', 'pipe', 'pipe'];
		maxBuffer?: number;
		env?: NodeJS.ProcessEnv;
	},
) => unknown;

export interface HostVerifyPassOutcome {
	status: 'PASS';
	ok: true;
	exitCode: 0;
	command: string;
	argv: readonly string[];
	result: Record<string, unknown>;
	preflightResult: Record<string, unknown>;
}

export interface HostVerifyFailOutcome {
	status: 'FAIL';
	ok: false;
	exitCode: number;
	command: string;
	argv: readonly string[];
	output: string;
	processFailed: boolean;
	completedExitCode?: number;
	freshResult?: boolean;
	preflightResult?: Record<string, unknown>;
	candidateVerification?: Extract<CandidateCoverageResult, { ok: false }>;
}

export type HostVerifyOutcome = HostVerifyPassOutcome | HostVerifyFailOutcome;

function resolveVerifyConfig({
	worktreeDir,
	rootDir,
	profile,
	verify,
}: {
	worktreeDir: string;
	rootDir?: string;
	profile?: HostProfile;
	verify?: HostVerifyConfig;
}): HostVerifyConfig {
	if (verify) {
		return verify;
	}
	if (profile) {
		return profile.verify;
	}
	if (rootDir) {
		return loadHostProfile(rootDir).verify;
	}
	const worktreeProfilePath = path.join(worktreeDir, HOST_PROFILE_RELATIVE_PATH);
	if (fs.existsSync(worktreeProfilePath)) {
		return loadHostProfile(worktreeDir).verify;
	}
	return loadHostProfile(REPOSITORY_ROOT).verify;
}

export async function runHostVerify({
	worktreeDir,
	rootDir,
	profile,
	verify,
	baseSha,
	baseCommitSha,
	expectedHead,
	expectedHeadSha,
	headLabel = 'authorized base',
	expectedBase,
	candidateCoverageContext,
	committedVerification = false,
	expectedCandidateCoverage,
	execCli = execFileSync,
}: {
	worktreeDir: string;
	rootDir?: string;
	profile?: HostProfile;
	verify?: HostVerifyConfig;
	baseSha?: string;
	baseCommitSha?: string;
	expectedHead?: string;
	expectedHeadSha?: string;
	headLabel?: string;
	expectedBase?: string;
	candidateCoverageContext?: {
		candidateTreeSha: string;
		validatedPackages: readonly string[];
		changedPaths: readonly { readonly path: string; readonly packageId: string | null }[];
	};
	committedVerification?: boolean;
	expectedCandidateCoverage?: HostVerifyConfig['coverage'];
	execCli?: VerifyExecCliFn;
}): Promise<HostVerifyOutcome> {
	const verifyConfig = resolveVerifyConfig({ worktreeDir, rootDir, profile, verify });
	if (candidateCoverageContext &&
		JSON.stringify(verifyConfig.coverage ?? null) !== JSON.stringify(expectedCandidateCoverage ?? null)) {
		return { status: 'FAIL', ok: false, exitCode: 1, command: verifyConfig.argv.join(' '),
			argv: verifyConfig.argv, output: 'Candidate coverage differs from authorization', processFailed: false,
			candidateVerification: { ok: false, reason: 'PACKAGE_COVERAGE_MISSING',
				candidateTreeSha: candidateCoverageContext.candidateTreeSha,
				unverifiedPaths: candidateCoverageContext.changedPaths.map((item) => item.path).sort() } };
	}
	if (verifyConfig.coverage && !candidateCoverageContext && !committedVerification) {
		return {
			status: 'FAIL', ok: false, exitCode: 1, command: verifyConfig.argv.join(' '),
			argv: verifyConfig.argv, output: 'Candidate-bound coverage enforcement is not available', processFailed: false,
		};
	}
	const resolvedBaseSha = baseSha ?? baseCommitSha ?? '';
	const resolvedExpectedHead = expectedHead ?? expectedHeadSha ?? resolvedBaseSha;
	const argv = Object.freeze(
		verifyConfig.argv.map((token) => token.replaceAll('{baseSha}', resolvedBaseSha)),
	);
	const executable = argv[0] ?? '';
	const args = argv.slice(1);
	const command = argv.join(' ');
	const priorResultIdentity = receiptIdentity(worktreeDir, verifyConfig.resultPath);
	const validateCoverage = (result: Record<string, unknown>): HostVerifyFailOutcome | null => {
		if (!candidateCoverageContext) return null;
		const checked = validateCandidateCoverage({ coverage: verifyConfig.coverage, result, ...candidateCoverageContext });
		if (checked.ok) {
			result.candidateTreeSha = checked.candidateTreeSha;
			result.validatedPackages = [...checked.validatedPackages];
			return null;
		}
		return { status: 'FAIL', ok: false, exitCode: 1, command, argv,
			output: `Candidate verification failed: ${checked.reason}`, processFailed: false, candidateVerification: checked };
	};
	if (candidateCoverageContext &&
		(!verifyConfig.coverage || candidateCoverageContext.changedPaths.some((item) => item.packageId === null))) {
		const failure = validateCoverage({});
		if (failure) return failure;
	}

	let stdout = '';
	let stderr = '';
	let exitCode = 0;
	let completedExitCode: number | undefined;
	try {
		const rawOut = await Promise.resolve(
			execCli(executable, args, {
				cwd: worktreeDir,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
				maxBuffer: COMMAND_MAX_BUFFER_BYTES,
				env: {
					...process.env,
					CI: 'true',
				},
			}),
		);
		stdout = String(rawOut ?? '');
	} catch (error: unknown) {
		const errObj =
			error && typeof error === 'object'
				? (error as {
						status?: unknown;
						code?: unknown;
						stdout?: unknown;
						stderr?: unknown;
						message?: unknown;
						signal?: unknown;
						killed?: unknown;
				  })
				: {};
		const rawExit = errObj.status ?? errObj.code;
		exitCode = typeof rawExit === 'number' ? rawExit : 1;
		if (typeof errObj.status === 'number' && Number.isSafeInteger(errObj.status) &&
			errObj.status > 0 && errObj.signal === null && errObj.killed !== true &&
			typeof errObj.code !== 'string') completedExitCode = errObj.status;
		stdout = errObj.stdout != null ? String(errObj.stdout) : '';
		stderr =
			errObj.stderr != null
				? String(errObj.stderr)
				: typeof errObj.message === 'string'
					? errObj.message
					: '';
	}

	if (!verifyConfig.resultPath) {
		if (exitCode !== 0) {
			return {
				status: 'FAIL',
				ok: false,
				exitCode,
				command,
				argv,
				output: `${stdout}\n${stderr}`,
				processFailed: true,
			};
		}
		const preflightResult: Record<string, unknown> = {
			status: 'OK',
			canonical: true,
			exitCode: 0,
			base: resolvedBaseSha,
			gitHeadSha: resolvedExpectedHead,
		};
		const coverageFailure = validateCoverage(preflightResult);
		if (coverageFailure) return coverageFailure;
		return {
			status: 'PASS',
			ok: true,
			exitCode: 0,
			command,
			argv,
			result: preflightResult,
			preflightResult,
		};
	}

	const resultFilePath = path.join(worktreeDir, verifyConfig.resultPath);
	if (!fs.existsSync(resultFilePath)) {
		return {
			status: 'FAIL',
			ok: false,
			exitCode: exitCode !== 0 ? exitCode : 1,
			command,
			argv,
			output: `${stdout}\n${stderr}`,
			processFailed: exitCode !== 0,
		};
	}

	let preflightResult: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(resultFilePath, 'utf8'));
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('Preflight JSON is not an object');
		}
		preflightResult = parsed as Record<string, unknown>;
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			status: 'FAIL',
			ok: false,
			exitCode: 1,
			command,
			argv,
			output: `Failed to parse ${path.basename(verifyConfig.resultPath)}: ${message}`,
			processFailed: false,
		};
	}

	const failParsed = ({
		exitCode: failedExit,
		output,
		processFailed,
	}: {
		exitCode: number;
		output: string;
		processFailed: boolean;
	}): HostVerifyFailOutcome => ({
		status: 'FAIL',
		ok: false,
		exitCode: failedExit,
		command,
		argv,
		output,
		processFailed,
		preflightResult,
		...(completedExitCode !== undefined ? { completedExitCode } : {}),
		freshResult: receiptChanged(priorResultIdentity, receiptIdentity(worktreeDir, verifyConfig.resultPath)),
	});

	if (exitCode !== 0) {
		return failParsed({
			exitCode,
			output: `${stdout}\n${stderr}`,
			processFailed: true,
		});
	}

	const requiredOutcome = verifyConfig.require ?? DEFAULT_VERIFY_REQUIRE;
	const headField = verifyConfig.headField ?? DEFAULT_VERIFY_HEAD_FIELD;

	if (
		preflightResult.status !== requiredOutcome.status ||
		preflightResult.canonical !== requiredOutcome.canonical
	) {
		const resultExit =
			typeof preflightResult.exitCode === 'number' && preflightResult.exitCode !== 0
				? preflightResult.exitCode
				: 1;
		return failParsed({
			exitCode: resultExit,
			output: `Preflight reported non-canonical outcome: status=${String(preflightResult.status)}, canonical=${String(preflightResult.canonical)}`,
			processFailed: false,
		});
	}

	if (
		typeof expectedBase === 'string' &&
		expectedBase.length > 0 &&
		preflightResult.base !== undefined &&
		preflightResult.base !== expectedBase
	) {
		return failParsed({
			exitCode: 1,
			output: `Preflight result base commit '${String(preflightResult.base)}' does not match authorized base '${expectedBase}'`,
			processFailed: false,
		});
	}

	const actualHead = preflightResult[headField];
	if (resolvedExpectedHead.length > 0 && actualHead !== resolvedExpectedHead) {
		return failParsed({
			exitCode: 1,
			output: `Preflight result ${headField} '${String(actualHead)}' does not match ${headLabel} '${resolvedExpectedHead}'`,
			processFailed: false,
		});
	}

	const coverageFailure = validateCoverage(preflightResult);
	if (coverageFailure) return coverageFailure;
	return {
		status: 'PASS',
		ok: true,
		exitCode: 0,
		command,
		argv,
		result: preflightResult,
		preflightResult,
	};
}
