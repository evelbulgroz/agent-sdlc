import fs from 'node:fs';
import path from 'node:path';
import { clampPreparationTimeout } from '../../execution/host-command-environment.ts';
import { resolveImplementationRouteCapability } from '../../host/implementation-route-capability.ts';
import { RoleRegistry } from '../../roles/role-registry.ts';
import { runCheckRun, type CapabilityEnvironment, type CheckRunReport } from '../../workflow/pinned-check-run.ts';
import { pinnedPlanReadiness } from '../pinned-plan-readiness.ts';
import { resolveTaskManifest } from '../run-context.ts';
import type { ParsedArguments } from '../arguments.ts';
import type { CommandDispatchOptions } from './index.ts';

const HOST_PREFLIGHT_BUDGET_MS = 900_000;
const NEEDS_RUN = 'NOT_RUNNABLE_BEFORE_START: needs the admitted run (pins, runtime digest, hydrated worktree)';

function onPath(name: string, env: NodeJS.ProcessEnv): boolean {
	return (env.PATH ?? '').split(path.delimiter).some((dir) => dir !== '' && isExecutable(path.join(dir, name)));
}

function isExecutable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function hostCapabilityEnvironment(env: NodeJS.ProcessEnv = process.env): CapabilityEnvironment {
	return {
		executable: isExecutable,
		systemdDelegation: () => typeof process.getuid === 'function' && fs.existsSync(`/run/user/${process.getuid()}/systemd`),
		corepackHome: () => onPath('corepack', env),
		registryAuth: () => Boolean(env.GITHUB_PACKAGES_TOKEN) || Boolean(env.NPM_CONFIG_USERCONFIG && fs.existsSync(env.NPM_CONFIG_USERCONFIG)),
		hostTimeoutMs: () => clampPreparationTimeout(HOST_PREFLIGHT_BUDGET_MS) ?? Number.NaN,
	};
}

/** Pre-admit probe: plan readiness and sandbox capabilities run for real; checks that need an admitted run report skipped, so the exit is never a false green. */
export async function shellCheckRun(parsed: ParsedArguments, options: CommandDispatchOptions): Promise<Record<string, unknown>> {
	const { rootDir } = options;
	const routeId = resolveImplementationRouteCapability(rootDir, parsed.values.get('--implementation-route') ?? '').routeId;
	const loaded = new RoleRegistry({ rootDir }).load();
	const manifest = resolveTaskManifest(parsed, { rootDir, maxBytes: loaded.workflow.limits.maxGoalBytes });
	const taskIds = (manifest?.tasks ?? []).map((task) => task.taskId);
	const report: CheckRunReport = await runCheckRun({
		ledger: () => null,
		environment: hostCapabilityEnvironment(options.env ?? process.env),
		planFindings: () => pinnedPlanReadiness(routeId, manifest).findings,
		verifyPins: () => { throw new Error(NEEDS_RUN); },
		compareDigests: () => ({ ok: false, code: NEEDS_RUN }),
		hydrate: () => { throw new Error(NEEDS_RUN); },
		taskIds,
		requireSandbox: true,
		runNamedCheck: async () => ({ skipped: NEEDS_RUN }),
	});
	return { routeId, ready: report.exitCode === 0, exitCode: report.exitCode, ledgerUnchanged: report.ledgerUnchanged, entries: report.entries };
}

export const shellCheckRunExit = (result: Record<string, unknown>): number => (result.ready ? 0 : 2);
