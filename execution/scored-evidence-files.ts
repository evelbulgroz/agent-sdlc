const PACKAGE_LOCAL = 'Package-local files may be inspected for prior art, but do NOT modify files outside the authorized mutation path prefixes.';
const CASE_ID = /^AC-\d{2,}\.[1-9]\d*$/;

export function planEvidenceObligations(taskPlan: object | null | undefined): unknown {
	if (!taskPlan || !('evidenceObligations' in taskPlan)) return undefined;
	return taskPlan.evidenceObligations;
}

/** Insert owned case-id and test-file bullets before the package-local sentence. */
export function implementerSpecSummary(summary: string, obligations: unknown, taskId: string): string {
	if (!Array.isArray(obligations)) return summary;
	const bullets: string[] = [];
	for (const row of obligations) {
		if (!row || typeof row !== 'object') continue;
		const owner = 'owner' in row ? row.owner : null;
		if (!owner || typeof owner !== 'object') continue;
		if (!('kind' in owner) || owner.kind !== 'task' || !('id' in owner) || owner.id !== taskId) continue;
		const caseId = 'caseId' in row ? row.caseId : null;
		if (typeof caseId !== 'string' || !CASE_ID.test(caseId)) continue;
		const testCases = 'testCases' in row && Array.isArray(row.testCases) ? row.testCases : [];
		for (const testCase of testCases) {
			const file = testCase && typeof testCase === 'object' && 'file' in testCase && typeof testCase.file === 'string'
				? testCase.file
				: '';
			if (file.length === 0) continue;
			bullets.push(`- ${caseId} ${file}`);
		}
	}
	if (bullets.length === 0) return summary;
	const at = summary.indexOf(PACKAGE_LOCAL);
	if (at < 0) return summary;
	return `${summary.slice(0, at)}Scored evidence files:\n${bullets.join('\n')}\n${summary.slice(at)}`;
}
