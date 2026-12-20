import type { RuntimeState } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import { hashPilotActivationManifest, validatePilotActivationManifest } from '../policy/pilot-activation-manifest.ts';
import { hashPilotPlanningManifest } from '../policy/pilot-planning-manifest.ts';
import type { GitCliFn } from './git-manager.ts';
import { inspectPilotBaseContext } from './pilot-base-context.ts';
import { assertPilotBasePolicy } from './pilot-base-policy.ts';
import { pilotPlanningBoundEvent } from './pilot-dispatch-guard.ts';

/** Performs offline preparation only. Approval must come from the trusted operator boundary, never the manifest. */
export function preparePilotActivation({
	input, approval, snapshot, rootDir, gitCli, now,
}: {
	input: unknown;
	approval: { manifestHash: string; arm: 'api' | 'codex'; runId: string };
	snapshot: Pick<RuntimeState, 'runId' | 'runtimeRevision' | 'approvedSpecHash' | 'taskManifestHash'>;
	rootDir: string;
	gitCli: GitCliFn;
	now: Date;
}) {
	const manifest = validatePilotActivationManifest(input);
	const manifestHash = hashPilotActivationManifest(manifest);
	const arm = approval.arm === 'api' ? manifest.api : approval.arm === 'codex' ? manifest.codex : null;
	if (!arm || manifestHash !== approval.manifestHash || snapshot.runId !== approval.runId || arm.runId !== snapshot.runId ||
		manifest.planning.approvedSpecHash !== snapshot.approvedSpecHash ||
		manifest.planning.taskManifestHash !== snapshot.taskManifestHash ||
		!Number.isFinite(now.getTime()) || manifest.budget.deadlineAtMs <= now.getTime()) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot activation does not match the approved arm, run, inputs or deadline');
	}
	assertPilotBasePolicy(rootDir, gitCli, manifest.planning.baseCommitSha, manifest.policy);
	const baseContext = inspectPilotBaseContext(rootDir, gitCli, manifest);
	return {
		status: 'offline-only',
		...(baseContext ? { baseContext } : {}),
		event: pilotPlanningBoundEvent(snapshot, {
			arm: approval.arm, scopeId: manifest.budget.scopeId, manifest: manifest.planning,
			manifestHash: hashPilotPlanningManifest(manifest.planning),
			activation: { manifestHash, manifest },
		}),
	};
}
