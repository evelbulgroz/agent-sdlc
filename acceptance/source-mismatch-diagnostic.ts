import { canonicalJson } from '../policy/contracts/primitives.ts';
import { RelPath } from '../policy/contracts/quality-primitives.ts';
import {
	MAX_SOURCE_MISMATCH_DIAGNOSTIC_BYTES, SourceMismatchDiagnosticSchema,
	type SourceMismatchDiagnostic,
} from '../policy/source-mismatch-diagnostic.ts';
import type { EvidenceObligation } from '../policy/contracts/quality-evidence-schema.ts';
import type { CaseRow, SourceCaseIdentity } from './report-formats.ts';

const compare = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const tags = (name: string, type: 'ac' | 'case'): string[] => {
	const pattern = type === 'ac' ? /(?:^|\s)@ac (AC-\d{2,})(?=\s|$)/g : /(?:^|\s)@case (AC-\d+\.\d+)(?=\s|$)/g;
	return [...new Set([...name.matchAll(pattern)].map((match) => match[1]))].sort(compare);
};
const safeFile = (file: unknown): file is string =>
	RelPath.safeParse(file).success && typeof file === 'string' && !/[\u0000-\u001f\u007f-\u009f]/.test(file);

export function buildSourceMismatchDiagnostic(
	rows: readonly CaseRow[],
	targets: readonly SourceCaseIdentity[],
	obligations: readonly Pick<EvidenceObligation, 'obligationId' | 'criterionId' | 'caseId' | 'testCases'>[],
): SourceMismatchDiagnostic {
	const entries: SourceMismatchDiagnostic['mismatches'] = [];
	let omittedMismatches = 0;
	for (const target of targets) {
		const sameCase = rows.filter((row) => tags(row.name, 'case').includes(target.caseId));
		if (!sameCase.length) continue;
		const matched = sameCase.some((row) => {
			const cases = tags(row.name, 'case');
			const criteria = tags(row.name, 'ac');
			return cases.length === 1 && criteria.length === 1 && RelPath.safeParse(row.file).success &&
				row.file === target.file && criteria[0] === target.criterionId;
		});
		if (matched) continue;
		const candidates = sameCase.map((row) => {
			const criterionIds = tags(row.name, 'ac');
			const allCaseIds = tags(row.name, 'case');
			const caseIds = allCaseIds.filter((id) => /^AC-\d{2,}\.\d+$/.test(id));
			const problems: Array<'FILE_MISSING' | 'FILE_INVALID' | 'CRITERION_MISSING' | 'CRITERION_AMBIGUOUS' | 'CASE_AMBIGUOUS'> = [];
			if (!row.file) problems.push('FILE_MISSING');
			else if (!safeFile(row.file)) problems.push('FILE_INVALID');
			if (!criterionIds.length) problems.push('CRITERION_MISSING');
			if (criterionIds.length > 1) problems.push('CRITERION_AMBIGUOUS');
			if (allCaseIds.length > 1) problems.push('CASE_AMBIGUOUS');
			return { ...(safeFile(row.file) ? { file: row.file } : {}), criterionIds, caseIds, problems: problems.sort(compare) };
		});
		const unique = [...new Map(candidates.map((candidate) => [JSON.stringify(candidate), candidate])).entries()]
			.sort(([a], [b]) => compare(a, b)).map(([, candidate]) => candidate);
		for (const obligation of obligations) {
			if (obligation.criterionId !== target.criterionId || obligation.caseId !== target.caseId ||
				!obligation.testCases.some((item) => item.file === target.file)) continue;
			if (!safeFile(target.file)) { omittedMismatches += 1; continue; }
			entries.push({ ...target, obligationId: obligation.obligationId,
				candidates: unique.slice(0, 8), omittedCandidates: Math.max(0, unique.length - 8) });
		}
	}
	const keyCompare = (a: typeof entries[number], b: typeof entries[number]) =>
		compare(a.file, b.file) || compare(a.criterionId, b.criterionId) ||
		compare(a.caseId, b.caseId) || compare(a.obligationId, b.obligationId);
	entries.sort(keyCompare);
	const distinct = entries.filter((entry, index) => index === 0 || keyCompare(entry, entries[index - 1]) !== 0);
	omittedMismatches += Math.max(0, distinct.length - 16);
	const diagnostic: SourceMismatchDiagnostic = {
		code: 'REPORT_SOURCE_MISMATCH', mismatches: distinct.slice(0, 16), omittedMismatches,
	};
	while (diagnostic.mismatches.length &&
		Buffer.byteLength(canonicalJson(diagnostic), 'utf8') > MAX_SOURCE_MISMATCH_DIAGNOSTIC_BYTES) {
		diagnostic.mismatches.pop();
		diagnostic.omittedMismatches += 1;
	}
	return SourceMismatchDiagnosticSchema.parse(diagnostic);
}
