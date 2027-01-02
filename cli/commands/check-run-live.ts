import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordPins, verifyPins, type PinSpec } from '../../host/command-evidence.ts';
import { loadHostProfile } from '../../host/host-profile.ts';
import type { ImplementationRouteCapability } from '../../host/implementation-route-schema.ts';
import { pinnedCheckTimeoutCap, withPinnedPreparedMounts } from '../../workflow/pinned-prerequisite-mounts.ts';
import { writePinnedCheckSnapshot } from '../../workflow/pinned-check-snapshot.ts';
import { createRouteGitReader } from '../../workflow/route-base-tree.ts';
import type { PinnedVerificationRunner } from '../../workflow/pinned-task-verification.ts';
import { evaluateCanaryEligibility, evaluateCurrentCanaryGate } from '../../policy/reliability/canary.ts';
import type { CheckRunDeps } from '../../workflow/pinned-check-run.ts';
import type { CommandDispatchOptions } from './index.ts';

const NO_ROUTE = 'ROUTE_WORKSPACE_UNAVAILABLE: run through the host launcher so the pinned route and sandbox runner are attached';
const INHERITED = 'INHERITED_TREE_NOT_DERIVABLE: declared edits carry no content, so only tasks on the base tree can be proven before start';

interface PlanTask { readonly taskId: string; readonly targetPackage: string; readonly dependsOn: readonly string[]; readonly implementation?: { readonly checkIds: readonly string[] } }

function pinSpec(pin: { file: string } | { script: { file: string; name: string } }): PinSpec {
	return 'file' in pin ? { file: pin.file } : { script: { file: pin.script.file, name: pin.script.name } };
}

type Workspace = NonNullable<CommandDispatchOptions['frozenRouteWorkspace']>;
type LiveDeps = Pick<CheckRunDeps, 'verifyPins' | 'compareDigests' | 'hydrate' | 'runNamedCheck' | 'canary'>;

/** Run-less versions of the checks that normally need an admitted run; each reuses the production primitive and never opens a segment or reservation. */
export function liveCheckRunDeps(
	options: CommandDispatchOptions, capability: Readonly<ImplementationRouteCapability>, tasks: readonly PlanTask[],
	slices: readonly { kind: string; acceptanceCriteria: readonly string[] }[] = [],
): LiveDeps {
	const { rootDir } = options;
	const workspace = options.frozenRouteWorkspace as Workspace | undefined;
	const runner = (workspace?.codexCandidateQualification as { verificationRunner?: PinnedVerificationRunner } | undefined)?.verificationRunner;
	const profile = loadHostProfile(rootDir);
	const packages = [...new Set(tasks.map(task => task.targetPackage))];
	return {
		// Re-hashes every declared pin against the checkout; the approved pin values only exist once a run is admitted.
		verifyPins: () => {
			for (const command of Object.values(profile.productEvidence?.commands ?? {})) {
				verifyPins(rootDir, recordPins(rootDir, command.cwd, command.pins.map(pinSpec)));
			}
		},
		compareDigests: () => {
			if (!workspace) return { ok: false, code: NO_ROUTE };
			try {
				const result = workspace.governor.assessImplementationRoute({
					routeId: capability.routeId, profile: capability.profile, runId: 'check-run-probe', consumer: 'agent-sdlc',
				});
				return result.eligible ? { ok: true } : { ok: false, code: `ROUTE_NOT_ELIGIBLE: ${String(result.reason)}${result.reason === 'runtime-unqualified' ? ' (runtime digest mismatch, or the delegated cgroup unit is not active)' : ''}` };
			} catch (error) {
				return { ok: false, code: error instanceof Error ? error.message.slice(0, 300) : 'ROUTE_ASSESSMENT_FAILED' };
			}
		},
		// Same rule as `shell start`: only plans outside the canary limits need a current hosted canary. A manifest task without a complexityScore counts as outside, so this fails closed.
		canary: () => {
			if (evaluateCanaryEligibility({ tasks: tasks as never, slices }).eligible) return { ok: true };
			const gate = evaluateCurrentCanaryGate(rootDir);
			return gate.current ? { ok: true } : { ok: false, code: `${gate.status}: ${gate.reason ?? 'no qualification'}` };
		},
		hydrate: async () => {
			for (const target of packages) await withPinnedPreparedMounts(rootDir, target, async () => undefined);
		},
		runNamedCheck: async taskId => {
			const task = tasks.find(entry => entry.taskId === taskId);
			if (!task) return { skipped: 'TASK_UNKNOWN' };
			if (task.dependsOn.length) return { skipped: INHERITED };
			if (!runner) return { skipped: NO_ROUTE };
			const checkId = task.implementation?.checkIds[0];
			const argv = capability.checkCommands?.find(entry => entry.checkId === checkId)?.argv;
			const limit = capability.dataScope.checks.find(entry => entry.checkId === checkId)?.maxOutputBytes;
			if (!argv || limit === undefined) return { skipped: `CHECK_NOT_REGISTERED: ${String(checkId)}` };
			const tree = createRouteGitReader(rootDir, options.gitCli)(['rev-parse', 'HEAD^{tree}']).toString('ascii').trim();
			const timeoutMs = pinnedCheckTimeoutCap(rootDir, task.targetPackage);
			const signal = AbortSignal.timeout(timeoutMs);
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-run-'));
			try {
				writePinnedCheckSnapshot(rootDir, options.gitCli ?? (await import('node:child_process')).execFileSync, tree, directory, profile.policy?.secretPaths ?? [], signal);
				return await withPinnedPreparedMounts(rootDir, task.targetPackage, preparedMounts => runner(Object.freeze({
					argv, snapshotDirectory: directory, readOnlySource: true as const, maxOutputBytes: limit, timeoutMs, signal,
					...(preparedMounts ? { preparedMounts } : {}),
				})));
			} finally {
				fs.rmSync(directory, { recursive: true, force: true });
			}
		},
	};
}
