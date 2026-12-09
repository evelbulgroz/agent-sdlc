export type CandidateCoverageReason = 'CANDIDATE_MISMATCH' | 'CANDIDATE_IDENTITY_MISSING' |
	'PACKAGE_COVERAGE_MISSING' | 'UNVERIFIED_PATH';

export type CandidateCoverageResult =
	| { readonly ok: true; readonly candidateTreeSha: string; readonly validatedPackages: readonly string[] }
	| { readonly ok: false; readonly reason: CandidateCoverageReason; readonly candidateTreeSha: string; readonly unverifiedPaths: readonly string[] };

export function mapCandidatePackages({
	changedPaths, candidateWorkspace, allowedPackages, allowedPathPrefixes,
}: {
	changedPaths: readonly string[];
	candidateWorkspace: readonly { readonly path: string; readonly packageId: string }[];
	allowedPackages: readonly string[];
	allowedPathPrefixes: readonly string[];
}): { validatedPackages: string[]; changedPaths: { path: string; packageId: string | null }[] } {
	const inside = (file: string, prefix: string) =>
		prefix === '.' || file === prefix || file.startsWith(`${prefix.replace(/\/+$/, '')}/`);
	const workspace = [...candidateWorkspace].sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path));
	const allowed = new Set(allowedPackages);
	const validatedPackages = workspace.filter((item) => allowed.has(item.path)).map((item) => item.packageId).sort();
	return {
		validatedPackages,
		changedPaths: changedPaths.map((file) => {
			const match = workspace.find((item) => inside(file, item.path));
			return { path: file, packageId: match && allowed.has(match.path) && allowedPathPrefixes.some((p) => inside(file, p))
				? match.packageId : null };
		}),
	};
}

export function validateCandidateCoverage({
	coverage, result, candidateTreeSha, validatedPackages, changedPaths,
}: {
	coverage: { readonly mode: 'all' | 'reported' } | undefined;
	result: Readonly<Record<string, unknown>>;
	candidateTreeSha: string;
	validatedPackages: readonly string[];
	changedPaths: readonly { readonly path: string; readonly packageId: string | null }[];
}): CandidateCoverageResult {
	const paths = [...new Set(changedPaths.map((item) => item.path))].sort();
	const fail = (reason: CandidateCoverageReason, unverifiedPaths: readonly string[] = paths): CandidateCoverageResult =>
		({ ok: false, reason, candidateTreeSha, unverifiedPaths: [...new Set(unverifiedPaths)].sort() });
	const known = new Set(validatedPackages);
	if (known.size !== validatedPackages.length || validatedPackages.some((item) => !item)) {
		return fail('PACKAGE_COVERAGE_MISSING');
	}
	const unmapped = changedPaths.filter((item) => !item.packageId || !known.has(item.packageId));
	if (unmapped.length) return fail('UNVERIFIED_PATH', unmapped.map((item) => item.path));
	if (!coverage) {
		if (paths.length) return fail('PACKAGE_COVERAGE_MISSING');
		return { ok: true, candidateTreeSha, validatedPackages: [] };
	}
	let covered = [...validatedPackages];
	if (coverage.mode === 'reported') {
		if (typeof result.candidateTreeSha !== 'string' || !result.candidateTreeSha) return fail('CANDIDATE_IDENTITY_MISSING', []);
		if (result.candidateTreeSha !== candidateTreeSha) return fail('CANDIDATE_MISMATCH', []);
		if (!Array.isArray(result.validatedPackages) ||
			result.validatedPackages.some((item) => typeof item !== 'string' || !known.has(item)) ||
			new Set(result.validatedPackages).size !== result.validatedPackages.length) {
			return fail('PACKAGE_COVERAGE_MISSING');
		}
		covered = result.validatedPackages;
	}
	const coveredSet = new Set(covered);
	const missing = changedPaths.filter((item) => item.packageId === null || !coveredSet.has(item.packageId));
	if (missing.length) return fail('UNVERIFIED_PATH', missing.map((item) => item.path));
	return { ok: true, candidateTreeSha, validatedPackages: covered.sort() };
}
