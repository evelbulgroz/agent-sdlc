import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { computeWorktreeDigest } from '../execution/minimal-verification.ts';
import { bindPilotBaseBrief, type buildPilotBaseBrief } from '../execution/pilot-base-brief.ts';
import { PILOT_FILE_LIMIT } from '../execution/pilot-fixture-tools.ts';
import { assertToolPathContained } from '../execution/tool-path-guards.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { authenticatePilotTaskGrant, loadPilotOperatorKey, type PilotOperatorTrust } from './pilot-operator-authorization.ts';
import { createPilotPnpmPackageRunner } from './pilot-pnpm-package.ts';
import { runProvisionedPilotTaskPair } from './pilot-provisioned-pair.ts';
import { loadPinnedPilotTaskGovernor } from './pilot-task-governor-source.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

type Pair = Parameters<typeof runProvisionedPilotTaskPair>[0];
type Workspace = Parameters<Pair['createRuntime']>[0];
type Runtime = Awaited<ReturnType<Pair['createRuntime']>>;
type Brief = Extract<ReturnType<typeof buildPilotBaseBrief>, { schemaVersion: '2.0.0' }>;
type PackageRunner = ReturnType<typeof createPilotPnpmPackageRunner>;
type PackageResult = Awaited<ReturnType<PackageRunner['run']>>;
const PILOT_TASK_DISPATCH_ENABLED = false;

function readCandidate(root: string, file: string, sourcePrefix: string) {
	const target = assertToolPathContained(root, file, [sourcePrefix]);
	if (fs.realpathSync(target) !== target) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate contains a linked path');
	const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > PILOT_FILE_LIMIT) throw new TypeError('Invalid pilot package file');
		const buf = Buffer.alloc(PILOT_FILE_LIMIT + 1);
		const length = fs.readSync(fd, buf);
		if (length !== stat.size) throw new TypeError('Pilot package file size changed');
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, length));
	} finally {
		fs.closeSync(fd);
	}
}

export function createPilotPnpmChecks({
	workspace, brief, runner, packageHash, allowedPackages, signal,
}: {
	workspace: Workspace; brief: Brief; runner: PackageRunner; packageHash: string;
	allowedPackages: readonly string[]; signal: AbortSignal;
}): Pick<Runtime, 'prepareTask' | 'reviewEvidence'> {
	if (allowedPackages.length !== 1 || allowedPackages[0] !== runner.packagePath) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot verification must use the single approved workspace package');
	}
	const files = [...new Set(brief.tasks.flatMap(task => task.authoredPaths))].sort();
	const sourcePrefix = runner.packagePath === '.' ? 'src' : `${runner.packagePath}/src`;
	if (!files.length || files.some(file => !file.startsWith(`${sourcePrefix}/`) || !/\.tsx?$/u.test(file))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot can only replace TypeScript source or tests in the fixed package');
	}
	const completed = new Map<string, { taskId: string; candidateDigest: string; result: PackageResult }>();
	const last = brief.tasks.at(-1)?.taskId;
	const { tasks, ...common } = brief;
	return {
		async prepareTask({ arm }, task) {
			const index = tasks.findIndex(row => row.taskId === task.taskId);
			const stage = tasks[index];
			if (!stage) throw new SdlcError('AUTHORIZATION_INVALID', 'Missing approved pilot package task');
			const cumulative = [...new Set(tasks.slice(0, index + 1).flatMap(row => row.authoredPaths))];
			const candidate = workspace.candidates[arm];
			const digest = () => computeWorktreeDigest(candidate, files);
			let checked: { candidateDigest: string; result: PackageResult } | undefined;
			const { verificationCommand: _fixedByHost, ...taskBrief } = stage;
			return {
				specSummary: JSON.stringify({ ...common, task: taskBrief }),
				acceptanceCriteria: stage.acceptanceCriteria,
				command: runner.command,
				leaseFile: path.join(workspace.scratchDir, `${arm}-${task.taskId}.sqlite`),
				async checkSnapshot(snapshot, checkSignal) {
					const current = digest();
					checked = undefined;
					const replacements = Object.fromEntries(cumulative.map(file => [
						file, task.authoredPaths.includes(file) ? snapshot[file] : readCandidate(candidate, file, sourcePrefix),
					]));
					const combined = AbortSignal.any([signal, checkSignal]);
					return workspace.withVerificationTree(task.taskId, replacements, async (dir) => {
						const verified = () => computeWorktreeDigest(dir, files);
						if (verified() !== current) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot snapshot differs from its candidate');
						const result = await runner.run(dir, packageHash, combined);
						if (verified() !== current) return { exitCode: 1, output: 'Package verification modified the authored snapshot.' };
						if (result.exitCode === 0 && !combined.aborted && current === digest()) checked = { candidateDigest: current, result };
						return { exitCode: result.exitCode, output: result.output };
					});
				},
				execCli(command, args, options) {
					// MinimalExecutor confirms the already-run fixed gate; it never runs commands in the mutable candidate.
					if (options?.cwd !== candidate || sha256([command, ...args]) !== sha256(runner.command) ||
						checked?.candidateDigest !== digest()) throw new SdlcError('AUTHORIZATION_INVALID', 'No current pilot package check');
					return checked.result.output;
				},
				async verify() {
					if (!checked || checked.candidateDigest !== digest()) return false;
					completed.set(arm, { taskId: task.taskId, ...checked });
					return true;
				},
			};
		},
		async reviewEvidence({ arm }, candidateDigest) {
			const recorded = completed.get(arm);
			if (!recorded || recorded.taskId !== last || recorded.candidateDigest !== candidateDigest) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'No final full-package receipt for the pilot QA candidate');
			}
			const candidate = workspace.candidates[arm];
			const reviewDir = fs.mkdtempSync(path.join(workspace.scratchDir, `qa-${arm}-`));
			const before = path.join(reviewDir, 'base');
			const after = path.join(reviewDir, 'candidate');
			const touchedFiles = files.map(file => ({ path: file, content: readCandidate(candidate, file, sourcePrefix) }));
			const diff = touchedFiles.map(({ path: file, content }) => {
				fs.writeFileSync(before, workspace.readBaseFile(file));
				fs.writeFileSync(after, content);
				const result = spawnSync('/usr/bin/diff', ['-u', '--label', `a/${file}`, '--label', `b/${file}`, before, after],
					{ env: {}, encoding: 'utf8', timeout: 5000, maxBuffer: 256_000 });
				if (result.error || result.status !== 0 && result.status !== 1) throw new SdlcError('AUTHORIZATION_INVALID', 'Could not derive the pilot package diff');
				return result.stdout;
			}).join('');
			return {
				reviewDir, diff, touchedFiles, acceptanceCriteria: [...new Set(tasks.flatMap(task => task.acceptanceCriteria))],
				// Every stage belongs to this one package, so one final full-package result covers all its approved cases.
				receipts: tasks.map(({ taskId }) => ({
					taskId, candidateDigest, exitCode: recorded.result.exitCode, report: recorded.result.report,
				})),
			};
		},
	};
}

type FixedPnpmPair = Omit<Pair, 'createRuntime'> & {
	brief: Brief;
	tools: Parameters<typeof createPilotPnpmPackageRunner>[0];
	roleRegistry: Runtime['roleRegistry'];
	artifactStore: Runtime['artifactStore'];
};

type SignedRequest = { input: unknown; operatorSignature: unknown };
type TrustedLauncher = Omit<FixedPnpmPair, 'input' | 'approvedHash' | 'now'> & { operatorTrust: PilotOperatorTrust };
type OwnerLoader = (input: Pick<Parameters<typeof loadPinnedPilotTaskGovernor>[0], 'policyPath' | 'pins'>) =>
	Promise<Pick<Runtime, 'owner' | 'measureSources'>>;

/** Internal operator entry; only the trusted launcher supplies key provenance. */
export async function runPreparedPnpmPilotPair(
	request: SignedRequest, launcher: TrustedLauncher & { governorRoot: string; codexBinary: string },
) {
	if (!PILOT_TASK_DISPATCH_ENABLED) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Live pilot task dispatch is disabled');
	}
	const { governorRoot, codexBinary, ...trusted } = launcher;
	return runSignedPnpmPilotPair(request, trusted, ({ policyPath, pins }) =>
		loadPinnedPilotTaskGovernor({ governorRoot, binary: codexBinary, policyPath, pins }));
}

/** Internally shared with offline qualification; production fixes the owner loader above. */
export async function runSignedPnpmPilotPair(request: SignedRequest, launcher: TrustedLauncher, loadOwner: OwnerLoader) {
	const { operatorTrust, ...pair } = launcher;
	pair.signal.throwIfAborted();
	const operatorKey = loadPilotOperatorKey(operatorTrust);
	const { grant, approvalHash } = authenticatePilotTaskGrant(request.input, request.operatorSignature, operatorKey, Date.now());
	return runFixedPnpmPilotPair({ ...pair, input: grant, approvedHash: approvalHash, now: () => new Date() }, loadOwner);
}

async function runFixedPnpmPilotPair({
	brief, tools, roleRegistry, artifactStore, ...pair
}: FixedPnpmPair, loadOwner: OwnerLoader) {
	pair.signal.throwIfAborted();
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(pair.input);
	const { planning } = grant.activation;
	const packageHash = grant.pins.hostVerificationHash;
	const frozenBrief = structuredClone(brief);
	if (pair.approvedHash !== approvalHash || !packageHash || !grant.armOrder || !grant.activation.budget.armBudgets ||
		frozenBrief.schemaVersion !== '2.0.0' ||
		planning.allowedPackages.length !== 1 || planning.allowedPackages[0] !== tools.packagePath ||
		sha256(bindPilotBaseBrief(frozenBrief, planning)) !== sha256(planning)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot task launch needs the approved brief and fixed package runtime');
	}
	const runner = createPilotPnpmPackageRunner(tools);
	return runProvisionedPilotTaskPair({
		...pair, input: grant,
		async createRuntime(workspace) {
			if (await runner.measure() !== packageHash) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot package runtime differs from approval');
			const checks = createPilotPnpmChecks({
				workspace, brief: frozenBrief, runner, packageHash, allowedPackages: planning.allowedPackages, signal: pair.signal,
			});
			const governed = await loadOwner({ policyPath: workspace.policyPath, pins: grant.pins });
			return { ...checks, ...governed, roleRegistry, artifactStore };
		},
	});
}
