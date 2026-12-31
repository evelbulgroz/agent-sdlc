import fs from 'node:fs';
import path from 'node:path';
import { taskSegmentLeaseDigest, type TaskSegmentBridgeLease } from '@evelbulgroz/model-usage-govenor';
import { durableReplaceSync } from '@evelbulgroz/model-usage-govenor/atomic-file-state';
import { z } from 'zod';
import { HASH_PATTERN, RUN_ID_PATTERN, validateRunId } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { readRunDiscard } from './run-discard-record.ts';
import { acquireRunMutation, runLifecycleDirectory } from './run-mutation-lock.ts';

const digest = z.string().regex(HASH_PATTERN);
const leaseSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	leaseId: z.string(), taskId: z.string(), operationId: z.string(), attemptId: z.string(), recoveryLocator: z.string(),
	runId: z.string().regex(RUN_ID_PATTERN), endpointIdentity: digest, initialRevision: digest,
});
const acknowledgement = z.strictObject({
	schemaVersion: z.literal('1.0.0'), leaseDigest: digest, finalRevision: digest,
	fenceSequence: z.number().int().positive(), disposition: z.literal('drained'),
});
const recordSchema = z.discriminatedUnion('status', [
	z.strictObject({ lease: leaseSchema, status: z.literal('open') }),
	z.strictObject({ lease: leaseSchema, status: z.literal('revoked') }),
	z.strictObject({ lease: leaseSchema, status: z.literal('drained'), acknowledgement }),
]);
type Record = z.infer<typeof recordSchema>;
const MAX_RECORD_BYTES = 8192;

function storagePath(rootDir: string, runId: string) {
	return path.join(runLifecycleDirectory(rootDir), `${validateRunId(runId)}.bridge-lease.json`);
}

export function readTaskSegmentLease(rootDir: string, runId: string): Record | null {
	const file = storagePath(rootDir, runId);
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 ||
				stat.size > MAX_RECORD_BYTES || fs.realpathSync(file) !== file) throw new Error('Unsafe segment lease');
			const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1);
			const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
			if (count !== stat.size) throw new Error('Inconsistent segment lease size');
			const record = recordSchema.parse(JSON.parse(bytes.toString('utf8', 0, count)));
			const leaseDigest = taskSegmentLeaseDigest(record.lease);
			if (record.lease.runId !== runId ||
				(record.status === 'drained' && record.acknowledgement.leaseDigest !== leaseDigest)) {
				throw new Error('Segment lease identity mismatch');
			}
			return record;
		} finally { fs.closeSync(fd); }
	} catch (cause) {
		if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'ENOENT') {
			// A disappeared file after a successful open is not proof of absence.
			if ('syscall' in cause && cause.syscall === 'open') return null;
		}
		throw new SdlcError('STORE_CORRUPT', 'Task segment lease could not be verified', { runId }, { cause });
	}
}

function write(rootDir: string, record: Record) {
	durableReplaceSync(storagePath(rootDir, record.lease.runId), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

function locked<T>(rootDir: string, runId: string, kind: 'cancellation' | 'bridge-state' | 'bridge-writer', work: () => T): T {
	const release = acquireRunMutation(rootDir, runId, kind);
	try { return work(); } finally { release(); }
}

function denied(): never {
	throw new SdlcError('OPERATION_NOT_PERMITTED', 'Task segment lease is absent, revoked, or does not match');
}

function current(rootDir: string, lease: TaskSegmentBridgeLease) {
	const record = readTaskSegmentLease(rootDir, lease.runId);
	if (!record || taskSegmentLeaseDigest(record.lease) !== taskSegmentLeaseDigest(lease)) return denied();
	return record;
}

export function persistNewTaskSegmentLease(rootDir: string, lease: TaskSegmentBridgeLease, verifyInitial: () => void) {
	const exact = leaseSchema.parse(lease);
	taskSegmentLeaseDigest(exact);
	const runId = exact.runId;
	locked(rootDir, runId, 'cancellation', () => locked(rootDir, runId, 'bridge-writer', () =>
		locked(rootDir, runId, 'bridge-state', () => {
			const existing = readTaskSegmentLease(rootDir, runId);
			// A drained lease belongs to a finished segment. The next task is a new admission.
			if (readRunDiscard(rootDir, runId) || (existing && (existing.status !== 'drained' ||
				existing.lease.taskId === exact.taskId || existing.lease.attemptId === exact.attemptId))) denied();
			verifyInitial();
			write(rootDir, { lease: exact, status: 'open' });
		})));
}

export function underTaskSegmentWriter<T>(rootDir: string, runId: string, lease: TaskSegmentBridgeLease | undefined, work: () => T): T {
	return locked(rootDir, runId, 'bridge-writer', () => {
		if (lease ? lease.runId !== runId || current(rootDir, lease).status !== 'open' : readTaskSegmentLease(rootDir, runId)) return denied();
		return work();
	});
}

export async function underTaskSegmentCheck<T>(rootDir: string, lease: TaskSegmentBridgeLease, work: () => Promise<T>): Promise<T> {
	const release = acquireRunMutation(rootDir, lease.runId, 'bridge-writer');
	const assertOpen = () => { if (current(rootDir, lease).status !== 'open') denied(); };
	try {
		assertOpen();
		const result = await work();
		assertOpen();
		return result;
	} finally { release(); }
}

export function revokeAndDrainTaskSegment(
	rootDir: string, lease: TaskSegmentBridgeLease, verifyFinal: () => { sequence: number; revision: string },
) {
	locked(rootDir, lease.runId, 'bridge-state', () => {
		const record = current(rootDir, lease);
		if (record.status === 'open') write(rootDir, { lease: record.lease, status: 'revoked' });
	});
	return locked(rootDir, lease.runId, 'bridge-writer', () => locked(rootDir, lease.runId, 'bridge-state', () => {
		const record = current(rootDir, lease);
		if (record.status === 'open') return denied();
		if (record.status === 'drained') return record.acknowledgement;
		const final = verifyFinal();
		if (!Number.isSafeInteger(final.sequence) || final.sequence < 0 ||
			(final.sequence === 0 && final.revision !== record.lease.initialRevision)) return denied();
		const ack = acknowledgement.parse({
			schemaVersion: '1.0.0', leaseDigest: taskSegmentLeaseDigest(record.lease), finalRevision: final.revision,
			fenceSequence: final.sequence + 1, disposition: 'drained',
		});
		write(rootDir, { lease: record.lease, status: 'drained', acknowledgement: ack });
		return ack;
	}));
}
