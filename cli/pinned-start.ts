import { z } from 'zod';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { taskManifestHash } from '../workflow/specification.ts';
import type { TaskManifest } from '../policy/contracts.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const confirmation = z.strictObject({
	routeId: z.string().min(1),
	capabilityDigest: digest,
	goalDigest: digest,
	taskManifestHash: digest,
});
export type ConfirmedPinnedStart = z.infer<typeof confirmation>;

export function pinnedStartInputs(
	route: { routeId: string }, goal: string, manifest: Readonly<TaskManifest> | null,
): ConfirmedPinnedStart {
	if (manifest?.schemaVersion !== '2.0.0') {
		throw new SdlcError('TASK_PLAN_INVALID', 'A pinned start requires a version 2.0.0 task manifest');
	}
	return {
		routeId: route.routeId, capabilityDigest: sha256(route), goalDigest: sha256(goal),
		taskManifestHash: taskManifestHash(manifest),
	};
}

export function assertPinnedStartConfirmation(
	expected: ConfirmedPinnedStart, supplied: ConfirmedPinnedStart | undefined,
): void {
	const parsed = confirmation.safeParse(supplied);
	if (!parsed.success || sha256(parsed.data) !== sha256(expected)) {
		throw new SdlcError('STALE_RESPONSE', 'Pinned start requires the confirmed route, goal, and task manifest from shell start');
	}
}
