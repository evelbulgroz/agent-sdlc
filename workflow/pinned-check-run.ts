import { sha256 } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';

export type CheckRunStatus = 'pass' | 'fail' | 'skipped';

export interface CheckRunEntry {
	readonly id: string;
	readonly status: CheckRunStatus;
	readonly taskId?: string;
	readonly cause?: string;
	readonly tail?: string;
}

export interface CheckRunReport {
	readonly entries: readonly CheckRunEntry[];
	readonly exitCode: 0 | 1;
	readonly ledgerUnchanged: boolean;
}

export interface CapabilityEnvironment {
	executable(path: string): boolean;
	systemdDelegation(): boolean;
	corepackHome(): boolean;
	registryAuth(): boolean;
	hostTimeoutMs(): number;
}

export interface CheckRunDeps {
	readonly ledger: () => unknown;
	readonly environment: CapabilityEnvironment;
	readonly planFindings: () => readonly { code: string; taskId: string | null; message: string }[];
	readonly verifyPins: () => void;
	readonly compareDigests: () => { readonly ok: true } | { readonly ok: false; readonly code: string };
	readonly hydrate: () => void;
	/** The gate `shell start` enforces for plans that are not canary-eligible; omitted when the caller cannot evaluate it. */
	readonly canary?: () => { readonly ok: true } | { readonly ok: false; readonly code: string };
	readonly taskIds: readonly string[];
	/** Tree the task inherits: base plus the accepted candidate edits of earlier tasks. Declared edits name paths, not content, so the caller must supply it. */
	readonly runNamedCheck: (taskId: string) => Promise<{ readonly exitCode: number; readonly output: string } | { readonly skipped: string }>;
	readonly requireSandbox: boolean;
}

const TAIL_BYTES = 2048;
const REDACTIONS: readonly [RegExp, string][] = [
	[/\b[a-f0-9]{64}\b/giu, '[digest]'],
	[/\b(CODEX_API_KEY|GITHUB_PACKAGES_TOKEN|NPM_TOKEN)=\S+/gu, '$1=[redacted]'],
	[/(_authToken=)\S+/gu, '$1[redacted]'],
];

export function redactedTail(output: string): string {
	let text = output.length > TAIL_BYTES ? output.slice(-TAIL_BYTES) : output;
	for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement);
	return text;
}

export function probeCapabilities(environment: CapabilityEnvironment): CheckRunEntry[] {
	const fail = (id: string, cause: string): CheckRunEntry => ({ id, status: 'fail', cause });
	const pass = (id: string): CheckRunEntry => ({ id, status: 'pass' });
	const timeout = environment.hostTimeoutMs();
	return [
		environment.executable('/usr/bin/bwrap') ? pass('sandbox.bwrap') : fail('sandbox.bwrap', 'SANDBOX_TOOL_MISSING: /usr/bin/bwrap'),
		environment.executable('/usr/bin/strace') ? pass('sandbox.strace') : fail('sandbox.strace', 'SANDBOX_TOOL_MISSING: /usr/bin/strace'),
		environment.systemdDelegation() ? pass('sandbox.systemd-delegation') : fail('sandbox.systemd-delegation', 'SYSTEMD_DELEGATION_MISSING'),
		environment.corepackHome() ? pass('sandbox.corepack-home') : fail('sandbox.corepack-home', 'COREPACK_HOME_MISSING'),
		environment.registryAuth() ? pass('sandbox.registry-auth') : fail('sandbox.registry-auth', 'REGISTRY_AUTH_MISSING'),
		Number.isSafeInteger(timeout) && timeout > 0 ? pass('host.timeout') : fail('host.timeout', `HOST_TIMEOUT_NOT_INTEGER: ${String(timeout)}`),
	];
}

function attempt(id: string, run: () => void, taskId?: string): CheckRunEntry {
	try {
		run();
		return { id, status: 'pass' };
	} catch (error) {
		const cause = error instanceof SdlcError || error instanceof Error ? `${error.message}${(error as { detail?: string }).detail ? `: ${(error as { detail?: string }).detail}` : ''}` : String(error);
		return { id, status: 'fail', ...(taskId ? { taskId } : {}), cause: redactedTail(cause) };
	}
}

/** Runs every pre-admit check without touching the segment ledger; skipped and failed entries both end non-zero. */
export async function runCheckRun(deps: CheckRunDeps): Promise<CheckRunReport> {
	const before = sha256(deps.ledger());
	const entries: CheckRunEntry[] = [];
	const findings = deps.planFindings();
	entries.push(findings.length
		? { id: 'plan.readiness', status: 'fail', cause: findings.map((finding) => `${finding.code}${finding.taskId ? `@${finding.taskId}` : ''}: ${finding.message}`).join('; ') }
		: { id: 'plan.readiness', status: 'pass' });
	entries.push(attempt('pins', deps.verifyPins));
	const digests = deps.compareDigests();
	entries.push(digests.ok ? { id: 'digests', status: 'pass' } : { id: 'digests', status: 'fail', cause: digests.code });
	entries.push(attempt('hydration', deps.hydrate));
	const canary = deps.canary?.();
	if (canary) entries.push(canary.ok ? { id: 'canary', status: 'pass' } : { id: 'canary', status: 'fail', cause: canary.code });
	const capabilities = probeCapabilities(deps.environment);
	entries.push(...capabilities);
	const sandboxReady = capabilities.every((entry) => entry.status === 'pass');
	for (const taskId of deps.taskIds) {
		const id = `named-check.${taskId}`;
		if (deps.requireSandbox && !sandboxReady) {
			entries.push({ id, status: 'skipped', taskId, cause: 'SANDBOX_CAPABILITY_MISSING: the check never runs outside the pinned sandbox' });
			continue;
		}
		try {
			const result = await deps.runNamedCheck(taskId);
			if ('skipped' in result) entries.push({ id, status: 'skipped', taskId, cause: result.skipped });
			else if (result.exitCode === 0) entries.push({ id, status: 'pass', taskId });
			else entries.push({ id, status: 'fail', taskId, cause: 'PINNED_CHECK_BASELINE_FAILED', tail: redactedTail(result.output) });
		} catch (error) {
			entries.push({ id, status: 'fail', taskId, cause: redactedTail(error instanceof Error ? error.message : String(error)) });
		}
	}
	const ledgerUnchanged = sha256(deps.ledger()) === before;
	if (!ledgerUnchanged) entries.push({ id: 'ledger', status: 'fail', cause: 'LEDGER_CHANGED' });
	return { entries, exitCode: entries.every((entry) => entry.status === 'pass') ? 0 : 1, ledgerUnchanged };
}
