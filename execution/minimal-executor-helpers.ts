import { SourceMismatchDiagnosticSchema, type SourceMismatchDiagnostic } from '../policy/source-mismatch-diagnostic.ts';
import { Hash, Id, Tree } from '../policy/contracts/quality-primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { MinimalToolCallRecord } from './minimal-prompt.ts';
import { WRITE_TOOLS } from './minimal-verification.ts';
import { FILE_MODIFIED_FEEDBACK } from './last-summary.ts';

export interface CheckpointFailure {
	operationId: string;
	receiptHash: string;
	checkpointId: string;
	candidateTreeSha: string;
	sourceMismatch: SourceMismatchDiagnostic;
}

export function checkpointFailure(error: unknown): CheckpointFailure | undefined {
	if (!(error instanceof SdlcError) || error.code !== 'TASK_EXECUTION_FAILED' ||
		error.metadata.failureReason !== 'REPORT_SOURCE_MISMATCH') return undefined;
	const operationId = Id.safeParse(error.metadata.operationId);
	const receiptHash = Hash.safeParse(error.metadata.receiptHash);
	const checkpointId = Id.safeParse(error.metadata.checkpointId);
	const candidateTreeSha = Tree.safeParse(error.metadata.candidateTreeSha);
	const diagnostic = SourceMismatchDiagnosticSchema.safeParse(error.metadata.sourceMismatch);
	return operationId.success && receiptHash.success && checkpointId.success && candidateTreeSha.success && diagnostic.success
		? { operationId: operationId.data, receiptHash: receiptHash.data, checkpointId: checkpointId.data,
			candidateTreeSha: candidateTreeSha.data, sourceMismatch: diagnostic.data } : undefined;
}

const STALE_AUDIT_CHALLENGE = 'AUDIT_REQUIRED (candidateDigest=';

export function feedbackAfterWrite(feedback: string): string {
	if (feedback.startsWith(STALE_AUDIT_CHALLENGE)) return FILE_MODIFIED_FEEDBACK;
	if (!feedback.startsWith('quality-gate failed')) return feedback;
	const splitAt = feedback.indexOf('\n');
	return `Quality-gate findings below are the pre-write result.${splitAt === -1 ? '' : feedback.slice(splitAt)}`;
}

export function capResidue(calls: readonly MinimalToolCallRecord[], prior: string, cap: number): string {
	const paths: string[] = [];
	let last: MinimalToolCallRecord | undefined;
	for (const call of calls) {
		const name = call.toolName ?? '';
		const filePath = call.parameters?.path;
		if (typeof filePath === 'string' && filePath && (name === 'read_file' || WRITE_TOOLS.has(name)) && !paths.includes(filePath)) paths.push(filePath);
		if (name === 'run_allowlisted_command') last = call;
	}
	const stdout = last?.result?.stdout;
	const parts = [`Attempt ended at the tool-call cap of ${cap}. Raw tool results were dropped.`, ...paths];
	if (last) parts.push(`Last command exit ${String(last.result?.exitCode)}`);
	if (typeof stdout === 'string') parts.push(stdout.slice(0, 200));
	if (prior && !prior.startsWith('AUDIT_REQUIRED')) parts.push(prior);
	return parts.join('\n');
}

export interface PresenceTrack {
	remembered: string | null;
	continued: boolean;
}

/** The first copy of a presence sentence stays in the attempt. The same sentence again ends it. */
export function presenceStay(
	sentence: string | null,
	remembered: string | null,
): { stay: boolean; remembered: string | null } {
	if (sentence === null) return { stay: false, remembered: null };
	if (sentence === remembered) return { stay: false, remembered };
	return { stay: true, remembered: sentence };
}
