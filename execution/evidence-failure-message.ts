import type { CheckpointFailure } from './minimal-executor-helpers.ts';

const EVIDENCE_SUMMARY_LIMIT = 500;

/** Non-empty `evidence.summary` wins. A zero-length summary falls back to command output. */
export function repairFeedback(summary: string | undefined, output: string | undefined): string {
	if (typeof summary === 'string' && summary.length > 0) return summary;
	if (typeof output === 'string' && output.length > 0) return output;
	return '';
}

export function evidenceSummaryField(feedback: string): { evidenceSummary: string } | Record<string, never> {
	if (feedback.length === 0) return {};
	return { evidenceSummary: feedback.slice(0, EVIDENCE_SUMMARY_LIMIT) };
}

export function terminalEvidenceFailure(
	attempt: number,
	feedback: string,
	extra: { checkpointFailure?: CheckpointFailure } = {},
): {
	done: true;
	result: {
		status: 'failed';
		failureReason: 'evidence-failed';
		attempts: number;
		evidenceSummary?: string;
		checkpointFailure?: CheckpointFailure;
	};
} {
	return {
		done: true,
		result: {
			status: 'failed',
			failureReason: 'evidence-failed',
			attempts: attempt,
			...evidenceSummaryField(feedback),
			...extra,
		},
	};
}

export function formatTaskFailureMessage(
	taskId: string,
	result: { failureReason: string | null; lastSummary?: string; evidenceSummary?: string },
): string {
	const reason = String(result.failureReason);
	const head = result.evidenceSummary
		? `Implementer failed for task ${taskId}: ${reason}. ${result.evidenceSummary}`
		: `Implementer failed for task ${taskId}: ${reason}`;
	return result.lastSummary ? `${head} (implementer's last message: ${result.lastSummary})` : head;
}
