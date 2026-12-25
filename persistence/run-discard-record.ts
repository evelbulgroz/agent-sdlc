import fs from 'node:fs';
import path from 'node:path';
import { durableReplaceSync } from '@evelbulgroz/model-usage-govenor/atomic-file-state';
import { z } from 'zod';
import { validateRunId } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { runLifecycleDirectory } from './run-mutation-lock.ts';

const receiptSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	runId: z.string(),
	previousState: z.enum(['READY_FOR_GIT_APPROVAL', 'BLOCKED', 'ESCALATED', 'FAILED', 'BUDGET_EXHAUSTED', 'CANCELLED']),
	runtimeRevision: z.number().int().nonnegative(),
	candidateTree: z.string().nullable(),
	requestedAt: z.string(),
	completedAt: z.string().nullable(),
	worktrees: z.array(z.strictObject({ path: z.string(), device: z.string(), inode: z.string() })),
	pending: z.array(z.string()),
	cleanupReason: z.literal('worktree-removal-unverified').nullable(),
});
export type RunDiscardReceipt = z.infer<typeof receiptSchema>;
export const DISCARDABLE_STATES = receiptSchema.shape.previousState;

function receiptPath(rootDir: string, runId: string): string {
	return path.join(runLifecycleDirectory(rootDir), `${validateRunId(runId)}.discard.json`);
}

export function readRunDiscard(rootDir: string, runId: string): RunDiscardReceipt | null {
	const file = receiptPath(rootDir, runId);
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== path.resolve(file)) throw new Error('Unsafe receipt');
		const receipt = receiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
		if (receipt.runId !== runId || (receipt.completedAt && receipt.pending.length)) throw new Error('Receipt identity mismatch');
		return receipt;
	} catch (error) {
		if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
		throw new SdlcError('STORE_CORRUPT', `Discard receipt for ${runId} is unverifiable`, { runId }, { cause: error });
	}
}

export function writeRunDiscard(rootDir: string, receipt: RunDiscardReceipt): void {
	durableReplaceSync(receiptPath(rootDir, receipt.runId), `${JSON.stringify(receiptSchema.parse(receipt))}\n`, { mode: 0o600 });
}

export function discardStatus(receipt: RunDiscardReceipt) {
	return {
		runId: receipt.runId, state: receipt.previousState,
		runtimeRevision: receipt.runtimeRevision, discard: receipt,
		continuation: { action: 'stop', reason: 'COMPLETE' },
		hostInvocation: null, pendingInterrupt: null,
		message: receipt.completedAt ? 'Run discarded; evidence and accounting retained.' : 'Run fenced; worktree cleanup pending.',
	};
}
