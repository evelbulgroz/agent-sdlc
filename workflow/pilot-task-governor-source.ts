import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readCleanSmokeCommit } from '../cli/commands/pilot-smoke-preflight.ts';
import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';
import { pilotBaseFiles } from './pilot-base-files.ts';
import { createPilotHostGit } from './pilot-candidate-tree.ts';
import type { runLivePilotTaskPair } from './pilot-live-task-pair.ts';

const engineRoot = fileURLToPath(new URL('../', import.meta.url));
const ownerEntry = 'governor/pilot-live-task.ts';
type Owner = Parameters<typeof runLivePilotTaskPair>[0]['owner'];
type SourcePins = { engineCommit: string; governorCommit: string };

export function requirePinnedPilotSource(root: string, commit: string, entry: string, git: GitCliFn) {
	const rootDir = fs.realpathSync(root);
	if (readCleanSmokeCommit(git, rootDir, 'pilot source') !== commit) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot source checkout differs from the approved commit');
	}
	const file = path.join(rootDir, entry);
	const base = pilotBaseFiles(rootDir, git, commit, 262_144);
	const stats = fs.lstatSync(file);
	if (!stats.isFile() || stats.size > 262_144 || fs.realpathSync(file) !== file || !base.read(entry).equals(fs.readFileSync(file))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot source entry differs from its approved regular blob');
	}
	return file;
}

/** Loads the fixed governor entry only after validating both source pins; does not activate the owner. */
export async function loadPinnedPilotTaskGovernor({
	governorRoot, binary, policyPath, pins,
}: {
	governorRoot: string;
	binary: string;
	policyPath: string;
	pins: SourcePins;
}): Promise<{ owner: Owner; measureSources(): Promise<SourcePins> }> {
	const engineGit = createPilotHostGit(engineRoot);
	const governorGit = createPilotHostGit(governorRoot);
	const verify = () => {
		requirePinnedPilotSource(engineRoot, pins.engineCommit, 'workflow/pilot-task-governor-source.ts', engineGit);
		return requirePinnedPilotSource(governorRoot, pins.governorCommit, ownerEntry, governorGit);
	};
	const entry = verify();
	const loaded: Record<string, unknown> = await import(pathToFileURL(entry).href);
	const createOwner = loaded.createLiveTaskOwner;
	if (loaded.PILOT_TASK_OWNER_VERSION !== '1.0.0' || typeof createOwner !== 'function') {
		throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Pinned governor has no compatible live task owner');
	}
	const owner = createOwner({ policyPath, binary }) as Partial<Owner> | null;
	if (!owner || typeof owner.stateRoot !== 'string' || typeof owner.measure !== 'function' ||
		typeof owner.register !== 'function' || typeof owner.inspect !== 'function' || typeof owner.bind !== 'function') {
		throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Pinned governor returned an incompatible task owner');
	}
	return {
		owner: { stateRoot: owner.stateRoot, measure: owner.measure, register: owner.register, inspect: owner.inspect, bind: owner.bind },
		async measureSources() {
			verify();
			return { engineCommit: pins.engineCommit, governorCommit: pins.governorCommit };
		},
	};
}
