import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeArguments } from '../execution/isolated-prerequisites.ts';
import { populatePrerequisiteCandidateView } from '../execution/prerequisite-candidate-view.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { selectPreparationPlan, validatePreparationPolicy } from '../host/verification-preparation.ts';
import { SdlcError } from '../policy/errors.ts';

export const PREPARED_CHECK_TIMEOUT_MS = 300_000;
const SOURCE = '/source';
const WRITABLE_BYTES = 64 * 1024 * 1024;

/** Mounts for a pinned sandbox run: read-only dependency copies, runtime binds and scratch tmpfs directories. */
export type PinnedPreparedMounts = Readonly<{
	viewDirectory: string; dependencyPaths: readonly string[]; runtimePaths: readonly string[]; writablePaths: readonly string[];
}>;

export function preparationFailed(preparationReason: string, error?: unknown): never {
	throw new SdlcError('TASK_EXECUTION_FAILED', 'Pinned prerequisite mounts are unavailable',
		{ reason: 'PINNED_PREPARATION_FAILED', preparationReason }, { cause: error });
}

function makeMountpoint(root: string, relative: string, created?: string[]): void {
	const target = path.join(root, relative);
	if (created) {
		let missing = target;
		const absent: string[] = [];
		while (missing !== root && !fs.existsSync(missing)) { absent.push(missing); missing = path.dirname(missing); }
		created.push(...absent.reverse());
	}
	fs.mkdirSync(target, { recursive: true, mode: 0o700 });
	const real = fs.realpathSync(target);
	if (real !== path.join(fs.realpathSync(root), relative)) throw new Error('Mount point escapes its root');
}

/** Removes recorded mount points deepest first; a non-empty directory stays so the snapshot observer still sees the write. */
function releaseMountpoints(created: string[]): () => void {
	return () => {
		const pending = created.splice(0).sort((a, b) => b.length - a.length);
		let failure: unknown;
		for (const directory of pending) {
			try { fs.rmdirSync(directory); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') failure ??= error;
			}
		}
		if (failure) preparationFailed('runtime-mount-unavailable', failure);
	};
}

/** Bubble-wrap arguments and extra PATH directories for the prepared mounts, and a release for the mount points it created. */
export function pinnedMountArguments(mounts: PinnedPreparedMounts | undefined, snapshotDirectory?: string): { args: string[]; pathDirectories: string[]; release: () => void } {
	if (!mounts) return { args: [], pathDirectories: [], release: () => {} };
	const created: string[] = [];
	try {
		// bwrap cannot create mount points under a read-only bind, so they are made in the private copies first.
		if (snapshotDirectory) {
			for (const entry of mounts.dependencyPaths) makeMountpoint(snapshotDirectory, entry, created);
			for (const entry of mounts.writablePaths) makeMountpoint(snapshotDirectory, entry, created);
		}
		const args = [
			...mounts.dependencyPaths.flatMap(entry =>
				['--ro-bind', path.join(mounts.viewDirectory, entry), path.posix.join(SOURCE, entry)]),
			...runtimeArguments(mounts.runtimePaths),
			...mounts.writablePaths.flatMap(entry =>
				['--size', String(WRITABLE_BYTES), '--tmpfs', path.posix.join(SOURCE, entry)]),
		];
		const pathDirectories = mounts.runtimePaths.filter(entry => path.basename(entry) === 'bin' && fs.statSync(entry).isDirectory());
		return { args, pathDirectories, release: releaseMountpoints(created) };
	} catch (error) {
		try { releaseMountpoints(created)(); } catch { /* the original failure is reported */ }
		return preparationFailed('runtime-mount-unavailable', error);
	}
}

export function pinnedCheckTimeoutCap(rootDir: string, targetPackage: string): number {
	const { verificationPreparation } = loadHostProfile(rootDir);
	return selectPreparationPlan(verificationPreparation, [targetPackage]).prerequisites?.length ? PREPARED_CHECK_TIMEOUT_MS : 30_000;
}

/** Builds a per-execution copy of the declared dependency directories from the primary checkout. */
export async function withPinnedPreparedMounts<T>(
	rootDir: string, targetPackage: string, use: (mounts: PinnedPreparedMounts | undefined) => Promise<T>,
): Promise<T> {
	const profile = loadHostProfile(rootDir);
	const prerequisites = selectPreparationPlan(profile.verificationPreparation, [targetPackage]).prerequisites ?? [];
	if (!prerequisites.length) return use(undefined);
	let temp: string | undefined;
	let mounts: PinnedPreparedMounts;
	try {
		validatePreparationPolicy({ profile, rootDir });
		temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pinned-prerequisites-'));
		const viewDirectory = path.join(temp, 'view');
		fs.mkdirSync(viewDirectory, { mode: 0o700 });
		const sorted = (values: string[]) => [...new Set(values)].sort();
		const dependencyPaths = sorted(prerequisites.flatMap(step => [...step.dependencyPaths]));
		populatePrerequisiteCandidateView({
			worktreeDir: rootDir, viewDir: viewDirectory, dependencyPaths, secretPaths: profile.policy?.secretPaths ?? [],
			dependenciesOnly: true,
		});
		const writablePaths = sorted(prerequisites.flatMap(step => [...(step.writablePaths ?? [])]));
		for (const entry of writablePaths) makeMountpoint(viewDirectory, entry);
		mounts = {
			viewDirectory, dependencyPaths, runtimePaths: sorted(prerequisites.flatMap(step => [...step.runtimePaths])),
			writablePaths,
		};
	} catch (error) {
		if (temp) fs.rmSync(temp, { recursive: true, force: true });
		return preparationFailed('dependency-view-unavailable', error);
	}
	try {
		return await use(mounts);
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}
}
