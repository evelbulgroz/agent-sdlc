import { SourceMismatchDiagnosticSchema, type SourceMismatchDiagnostic } from './contracts/quality-evidence-schema.ts';
export { MAX_SOURCE_MISMATCH_DIAGNOSTIC_BYTES, SourceMismatchDiagnosticSchema } from './contracts/quality-evidence-schema.ts';
export type { SourceMismatchDiagnostic } from './contracts/quality-evidence-schema.ts';

export function sourceMismatchForRequest(
	value: unknown,
	obligations: readonly { obligationId: string; criterionId: string; caseId: string | null; testCases: readonly { file: string }[] }[],
): SourceMismatchDiagnostic | undefined {
	const parsed = SourceMismatchDiagnosticSchema.safeParse(value);
	if (!parsed.success || (!parsed.data.mismatches.length && !parsed.data.omittedMismatches)) return undefined;
	for (const item of parsed.data.mismatches) {
		if (!obligations.some((obligation) => obligation.obligationId === item.obligationId &&
			obligation.criterionId === item.criterionId && obligation.caseId === item.caseId &&
			obligation.testCases.some((testCase) => testCase.file === item.file))) return undefined;
		if (item.candidates.some((candidate) => !candidate.caseIds.includes(item.caseId) ||
			(candidate.file === item.file && candidate.criterionIds.length === 1 &&
				candidate.criterionIds[0] === item.criterionId && candidate.caseIds.length === 1 &&
				candidate.problems.length === 0))) return undefined;
	}
	return parsed.data;
}

export function formatSourceMismatch(diagnostic: SourceMismatchDiagnostic): string {
	const items = diagnostic.mismatches.map((item) => {
		const observed = item.candidates.map((candidate) => [
			candidate.file ?? 'file unavailable',
			candidate.criterionIds.join(',') || 'criterion unavailable',
			candidate.caseIds.join(','),
			...candidate.problems,
		].join(' ')).join('; ') || 'source unavailable';
		const omitted = item.omittedCandidates ? ` (${item.omittedCandidates} candidates omitted)` : '';
		return `${item.obligationId}: expected ${item.file} ${item.criterionId} ${item.caseId}; observed ${observed}${omitted}`;
	});
	if (diagnostic.omittedMismatches) items.push(`${diagnostic.omittedMismatches} mismatches omitted`);
	return items.join(' | ');
}
