import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const STATE = z.strictObject({
	attemptId: z.string(),
	revision: z.number().int().nonnegative(),
	fenced: z.union([z.literal(0), z.literal(1)]),
	pendingEdit: z.union([z.literal(0), z.literal(1)]),
});

export interface PilotFixtureLeaseBinding {
	readonly leaseFile: string;
	readonly attemptId: string;
}

function openLease({ leaseFile, attemptId }: PilotFixtureLeaseBinding, create: boolean) {
	if (typeof attemptId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(attemptId) ||
		!path.isAbsolute(leaseFile) || path.normalize(leaseFile) !== leaseFile ||
		fs.realpathSync(path.dirname(leaseFile)) !== path.dirname(leaseFile)) {
		throw new Error('Invalid fixture lease binding');
	}
	if (create) fs.closeSync(fs.openSync(leaseFile, 'wx', 0o600));
	const stat = fs.lstatSync(leaseFile);
	if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
		throw new Error('Fixture lease is not a private file');
	}
	const db = new DatabaseSync(leaseFile);
	try {
		db.exec('PRAGMA synchronous = FULL; PRAGMA busy_timeout = 2000');
		if (create) {
			db.exec(`CREATE TABLE lease (
				slot INTEGER PRIMARY KEY CHECK (slot = 1), attemptId TEXT NOT NULL,
				revision INTEGER NOT NULL, fenced INTEGER NOT NULL, pendingEdit INTEGER NOT NULL
			) STRICT`);
			db.prepare('INSERT INTO lease VALUES (1, ?, 0, 0, 0)').run(attemptId);
		}
		const select = db.prepare('SELECT attemptId, revision, fenced, pendingEdit FROM lease WHERE slot = 1');
		const read = () => {
			const state = STATE.parse(select.get());
			if (state.attemptId !== attemptId) throw new Error('Fixture lease attempt mismatch');
			return state;
		};
		read();
		function transaction<T>(work: () => T): T {
			db.exec('BEGIN IMMEDIATE');
			try {
				const result = work();
				db.exec('COMMIT');
				return result;
			} catch (error) {
				db.exec('ROLLBACK');
				throw error;
			}
		}
		return { db, read, transaction };
	} catch (error) {
		db.close();
		throw error;
	}
}

type Lease = ReturnType<typeof openLease>;

function fence({ db, read, transaction }: Lease) {
	return transaction(() => {
		const { attemptId, revision, fenced, pendingEdit } = read();
		if (!fenced) db.exec('UPDATE lease SET fenced = 1 WHERE slot = 1');
		const receipt = { attemptId, candidateRevision: revision, candidateUncertain: pendingEdit === 1 };
		return {
			...receipt,
			evidenceHash: pendingEdit ? undefined
				: createHash('sha256').update(JSON.stringify(['pilot-fixture-fence-v1', receipt])).digest('hex'),
		};
	});
}

/** Recovery can fence an existing lease but cannot reopen it or issue credentials. */
export function fencePilotFixtureLease(binding: PilotFixtureLeaseBinding) {
	const lease = openLease(binding, false);
	try {
		return fence(lease);
	} finally {
		lease.db.close();
	}
}

export function createPilotFixtureLease(binding: PilotFixtureLeaseBinding) {
	const lease = openLease(binding, true);
	const { db, read, transaction } = lease;
	return {
		isOpen() {
			const { fenced, pendingEdit } = read();
			return fenced === 0 && pendingEdit === 0;
		},
		revision() {
			return read().revision;
		},
		readCandidate<T>(observe: () => T) {
			return transaction(() => {
				const state = read();
				if (state.fenced || state.pendingEdit) throw new Error('Fixture read denied');
				return { result: observe(), candidateRevision: state.revision };
			});
		},
		applyEdit<T>(revision: number, mutate: () => T) {
			// Persist intent first. Rollback of the second transaction cannot hide a possibly applied write.
			transaction(() => {
				const state = read();
				if (state.fenced || state.pendingEdit || state.revision !== revision) throw new Error('Fixture edit denied');
				db.exec('UPDATE lease SET pendingEdit = 1 WHERE slot = 1');
			});
			return transaction(() => {
				const state = read();
				if (state.fenced || !state.pendingEdit || state.revision !== revision) throw new Error('Fixture edit fenced');
				const result = mutate();
				db.exec('UPDATE lease SET revision = revision + 1, pendingEdit = 0 WHERE slot = 1');
				return { result, candidateRevision: revision + 1 };
			});
		},
		fence: () => fence(lease),
		close: () => db.close(),
	};
}
