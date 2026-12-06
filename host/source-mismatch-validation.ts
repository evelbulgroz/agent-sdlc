import { buildSourceMismatchDiagnostic } from '../acceptance/source-mismatch-diagnostic.ts';
import { parseReport } from '../acceptance/report-formats.ts';
import { selectedSourceCaseIdentities, structuralIdentityFailure } from '../acceptance/source-case-selection.ts';
import { canonicalJson } from '../policy/contracts/primitives.ts';
import type { CommandRegistration, EvidenceRequest } from '../policy/contracts/quality-evidence-schema.ts';
import { sourceMismatchForRequest, type SourceMismatchDiagnostic } from '../policy/source-mismatch-diagnostic.ts';

export function validateSourceMismatch(
	value: unknown, request: EvidenceRequest, registration: CommandRegistration, reportBytes: Buffer,
): SourceMismatchDiagnostic | undefined {
	try {
		const supplied = sourceMismatchForRequest(value, request.obligations);
		if (!supplied || reportBytes.length > registration.limits.maxReportBytes) return undefined;
		const rows = parseReport(registration.reportFormat, reportBytes.toString('utf8'));
		const selected = selectedSourceCaseIdentities(request);
		if (structuralIdentityFailure(rows, selected, registration.retries) !== 'REPORT_SOURCE_MISMATCH') return undefined;
		const actual = buildSourceMismatchDiagnostic(rows, selected, request.obligations);
		return canonicalJson(supplied) === canonicalJson(actual) ? actual : undefined;
	} catch {
		return undefined;
	}
}
