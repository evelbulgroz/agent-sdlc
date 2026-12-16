import fs from 'node:fs';
import path from 'node:path';
import { parseAcceptanceCriterion } from '../workflow/acceptance-criteria.ts';
import { approvedAcIds, parseTestCitations } from './ac-citations.ts';

function packageRelativePath(targetPackage: string, filePath: string): string {
	const prefix = `${targetPackage.replace(/\/+$/, '')}/`.split('\\').join('/');
	const normalized = filePath.split('\\').join('/');
	return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
}

function commandListsRelativePath(command: readonly string[], relativePath: string): boolean {
	const token = relativePath.split('\\').join('/');
	return command.some((arg) => arg.split('\\').join('/') === token);
}

function isPackageE2ePath(testPath: string): boolean {
	return testPath.split('\\').join('/').split('/').includes('e2e');
}

function citedIds(source: string): { parents: ReadonlySet<string>; cases: ReadonlySet<string> } {
	const parents = new Set<string>();
	const cases = new Set<string>();
	for (const row of parseTestCitations(source)) {
		for (const id of row.acIds) parents.add(id);
		for (const caseId of row.caseIds) {
			cases.add(caseId);
			const parent = caseId.slice(0, caseId.lastIndexOf('.'));
			if (parent.length > 0) parents.add(parent);
		}
	}
	return { parents, cases };
}

function withoutDeferredCases(entry: string, deferred: ReadonlySet<string>): string {
	if (deferred.size === 0) return entry;
	const parsed = parseAcceptanceCriterion(entry);
	if (!parsed.ok || !parsed.cases.some((item) => deferred.has(item.id))) return entry;
	const kept = parsed.cases.filter((item) => !deferred.has(item.id));
	const cases = kept.length === 0
		? ''
		: ` Cases: ${kept.map((item) => `${item.id}: ${item.description}`).join('; ')}.`;
	const evidence = parsed.evidence ? ` Evidence: ${parsed.evidence}` : '';
	return `${parsed.id}: ${parsed.outcome}. Given ${parsed.given}. Then ${parsed.then}.${cases}${evidence}`;
}

/**
 * Unit evidence omits package e2e paths. A parent cited only in those files is
 * not a unit requirement. A case cited only there is not either, even when the
 * parent stays because a unit spec cites another case.
 */
export function requiredAcceptanceCriteria(
	criteria: readonly string[],
	testPaths: readonly string[],
	command: readonly string[],
	worktreeDir: string,
	targetPackage: string,
): readonly string[] {
	const rows = testPaths.map((filePath) => ({
		filePath,
		relativePath: packageRelativePath(targetPackage, filePath),
	}));
	if (!rows.some((row) => commandListsRelativePath(command, row.relativePath))) return criteria;
	const omitted = new Set(
		rows
			.filter(
				(row) =>
					isPackageE2ePath(row.relativePath) &&
					!commandListsRelativePath(command, row.relativePath),
			)
			.map((row) => row.filePath),
	);
	if (omitted.size === 0) return criteria;
	const inOmitted = new Set<string>();
	const elsewhere = new Set<string>();
	const omittedCases = new Set<string>();
	const keptCases = new Set<string>();
	for (const row of rows) {
		const absolute = path.join(worktreeDir, row.filePath);
		if (!fs.existsSync(absolute)) continue;
		const cited = citedIds(fs.readFileSync(absolute, 'utf8'));
		const parentDest = omitted.has(row.filePath) ? inOmitted : elsewhere;
		const caseDest = omitted.has(row.filePath) ? omittedCases : keptCases;
		for (const id of cited.parents) parentDest.add(id);
		for (const id of cited.cases) caseDest.add(id);
	}
	const deferred = new Set([...omittedCases].filter((id) => !keptCases.has(id)));
	return criteria
		.filter((entry) => {
			const id = approvedAcIds([entry])[0];
			return !id || !inOmitted.has(id) || elsewhere.has(id);
		})
		.map((entry) => withoutDeferredCases(entry, deferred));
}
