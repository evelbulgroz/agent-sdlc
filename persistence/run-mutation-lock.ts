import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { validateRunId } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { liveRunRoot } from './run-paths.ts';

export function runLifecycleDirectory(rootDir: string, create = false): string {
	const root = path.join(liveRunRoot(rootDir), '.lifecycle');
	if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	if (!create && !fs.existsSync(root)) return root;
	if (fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(root) !== path.resolve(root)) {
		throw new SdlcError('PATH_OUTSIDE_ROOT', 'Run lifecycle directory is not physically contained');
	}
	return root;
}

export function acquireRunMutation(rootDir: string, runId: string,
	kind: 'execution' | 'cancellation' | 'bridge-state' | 'bridge-writer' = 'execution',
): () => void {
	validateRunId(runId);
	const root = runLifecycleDirectory(rootDir, true);
	const suffix = kind === 'execution' ? '' : kind === 'cancellation' ? '.cancel' : `.${kind}`;
	const lock = path.join(root, `${runId}${suffix}.sqlite`);
	let db: DatabaseSync | undefined;
	try {
		const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, 0o600);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
				throw new Error('Untrusted lifecycle lock');
			}
		} finally {
			fs.closeSync(fd);
		}
		db = new DatabaseSync(lock);
		db.exec('BEGIN IMMEDIATE');
		const held = db;
		return () => { held.close(); };
	} catch (error) {
		db?.close();
		throw new SdlcError('STORE_BUSY', `Run ${runId} has an active or unverifiable mutation claim`, { runId }, { cause: error });
	}
}

export function underRunMutation<T>(rootDir: string, runId: string, action: () => T): T {
	const release = acquireRunMutation(rootDir, runId);
	try {
		// Cancellation may interrupt execution, but neither can overlap removal.
		const releaseCancellation = acquireRunMutation(rootDir, runId, 'cancellation');
		try { return action(); } finally { releaseCancellation(); }
	} finally {
		release();
	}
}
