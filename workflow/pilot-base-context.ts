import { createHash } from 'node:crypto';
import { canonicalPilotFixturePath, PILOT_FILE_LIMIT, validatePilotParityScope } from '../execution/pilot-fixture-tools.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { PilotActivationManifest } from '../policy/pilot-activation-manifest.ts';
import type { GitCliFn } from './git-manager.ts';
import { pilotBaseFiles } from './pilot-base-files.ts';

export function inspectPilotBaseContext(
	rootDir: string, gitCli: GitCliFn, { planning, readablePaths }: Pick<PilotActivationManifest, 'planning' | 'readablePaths'>,
) {
	if (planning.schemaVersion !== '2.0.0') return;
	let paths: Set<string>;
	try {
		paths = new Set(readablePaths.map(canonicalPilotFixturePath));
		const prefixes = planning.allowedPathPrefixes.map(canonicalPilotFixturePath);
		for (const task of planning.tasks) {
			validatePilotParityScope(paths, new Set(task.authoredPaths.map(canonicalPilotFixturePath)), prefixes);
		}
	} catch (error: unknown) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot context does not match the shared tool scope', {}, { cause: error });
	}
	const base = pilotBaseFiles(rootDir, gitCli, planning.baseCommitSha, PILOT_FILE_LIMIT);
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const files = [...paths].sort().map((path) => {
		try {
			const bytes = base.read(path);
			decoder.decode(bytes);
			return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
		} catch (error: unknown) {
			throw new SdlcError('AUTHORIZATION_INVALID', `Pilot context path '${path}' is not an approved UTF-8 file at the pinned base`, {}, { cause: error });
		}
	});
	const inventory = { baseCommitSha: planning.baseCommitSha, files };
	return { ...inventory, inventoryHash: sha256(inventory) };
}
