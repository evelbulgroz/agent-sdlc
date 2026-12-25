import { sha256, type RuntimeState, type TaskManifest, validateTaskManifest } from '../policy/contracts.ts';
import { SdlcError } from '../policy/errors.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';

export function readBoundTaskManifest(
	runtime: Pick<WorkflowRuntimeLike, 'artifactStore'>,
	snapshot: Readonly<RuntimeState>,
): Readonly<TaskManifest> | null {
	if (!snapshot.taskManifestArtifact) return null;
	let raw: Record<string, unknown>;
	try {
		raw = runtime.artifactStore.readJson(snapshot.taskManifestArtifact);
	} catch (error: unknown) {
		if (error && typeof error === 'object' && 'code' in error && error.code === 'ARTIFACT_CORRUPT') {
			throw new SdlcError(
				'INVALID_CONTRACT', 'Persisted task manifest bytes do not match the approved manifest artifact',
				{ taskManifestHash: snapshot.taskManifestHash }, { cause: error },
			);
		}
		throw error;
	}
	const manifest = validateTaskManifest(raw);
	const actualHash = sha256(manifest);
	if (actualHash !== snapshot.taskManifestHash) {
		throw new SdlcError(
			'INVALID_CONTRACT', 'Persisted task manifest does not match the approved task manifest hash',
			{ expectedTaskManifestHash: snapshot.taskManifestHash, actualTaskManifestHash: actualHash },
		);
	}
	return manifest;
}
