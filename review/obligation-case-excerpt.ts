import ts from 'typescript';
import { caseIdsInTitle, staticTestTitles } from '../acceptance/test-titles.ts';
import type { TouchedTestFileObject } from './excerpt-extractor.ts';
import { SdlcError } from '../policy/errors.ts';

function quotedTitle(title: string): string {
	if (!title.includes('"')) return `"${title}"`;
	if (!title.includes("'")) return `'${title}'`;
	if (!title.includes('`')) return `\`${title}\``;
	return `"${title.replaceAll('"', "'").replaceAll('`', "'")}"`;
}

/** Keeps the it/test bodies whose titles cite the obligated case ids. */
export function excerptObligatedCases({
	filePath, source, caseIds, maxBytes,
}: {
	filePath: string;
	source: string;
	caseIds: readonly string[];
	maxBytes: number;
}): { text: string; missingCaseIds: readonly string[] } {
	const requested = new Set(caseIds);
	const found = new Set<string>();
	const slices: string[] = [];
	const parsed = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true,
		filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
	if (!('parseDiagnostics' in parsed) || !Array.isArray(parsed.parseDiagnostics) || parsed.parseDiagnostics.length) {
		return { text: '', missingCaseIds: [...caseIds] };
	}
	const calls = new Map<string, ts.CallExpression>();
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && node.arguments.length >= 2) {
			const title = node.arguments[0];
			if (title) calls.set(`${node.getStart(parsed)}:${title.end}`, node);
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	for (const hit of staticTestTitles(source)) {
		if (hit.unresolved) continue;
		const cited = caseIdsInTitle(hit.title).filter((id) => requested.has(id));
		if (cited.length === 0) continue;
		const call = calls.get(`${hit.index}:${hit.index + hit.length}`);
		const callback = call?.arguments[1];
		if (!call || !callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) continue;
		const body = callback.body.getText(parsed);
		if (!body.includes('expect(') && !body.includes('assert')) continue;
		for (const id of cited) found.add(id);
		const semicolon = source.slice(call.end).match(/^[ \t]*;/)?.[0] ?? '';
		slices.push(`test(${quotedTitle(hit.title)}${source.slice(hit.index + hit.length, call.end)}${semicolon}`);
	}
	const missingCaseIds = caseIds.filter((id) => !found.has(id));
	if (missingCaseIds.length > 0 || slices.length === 0) {
		return { text: '', missingCaseIds: missingCaseIds.length > 0 ? missingCaseIds : [...caseIds] };
	}
	const text = slices.join('\n');
	const byteCount = Buffer.byteLength(text, 'utf8');
	if (byteCount > maxBytes) {
		throw new SdlcError('INPUT_OVERSIZED',
			`Obligated callback ${caseIds.join(', ')} in ${filePath} has ${byteCount} bytes; exceeds ${maxBytes} bytes`,
			{ byteCount, maxBytes });
	}
	return { text, missingCaseIds: [] };
}

export function fitCallback(text: string, caseId: string, budget: number): string {
	if (Buffer.byteLength(text, 'utf8') <= budget) return text;
	const lines = text.split('\n');
	const kept = new Set<number>();
	for (const [index, line] of lines.entries()) {
		if ((line.includes('@case') && line.includes(caseId)) || line.includes('expect(') || line.includes('assert')) {
			kept.add(index);
		}
	}
	const render = () => lines.filter((_line, index) => kept.has(index)).join('\n');
	if (Buffer.byteLength(render(), 'utf8') > budget) {
		throw new SdlcError('INPUT_OVERSIZED', `Obligated callback ${caseId} title and assertions exceed ${budget} bytes`);
	}
	for (const index of lines.keys()) {
		if (kept.has(index)) continue;
		kept.add(index);
		if (Buffer.byteLength(render(), 'utf8') > budget) kept.delete(index);
	}
	return render();
}

export function reserveObligatedCallbacks(
	caseIds: readonly string[], touchedFiles: readonly TouchedTestFileObject[], maxBytes: number,
): string {
	const excerpts: string[] = [];
	let remaining = 8192;
	for (const caseId of caseIds) {
		let callback = '';
		for (const file of touchedFiles) {
			if (typeof file.path !== 'string' || typeof file.content !== 'string') continue;
			const excerpt = excerptObligatedCases({
				filePath: file.path, source: file.content, caseIds: [caseId], maxBytes,
			});
			if (excerpt.text) { callback = excerpt.text; break; }
		}
		if (!callback) throw new SdlcError('INPUT_OVERSIZED', `excerpt-has-no-assertion: ${caseId}`);
		const excerpt = fitCallback(callback, caseId, remaining - (excerpts.length > 0 ? 1 : 0));
		remaining -= Buffer.byteLength(excerpt, 'utf8') + (excerpts.length > 0 ? 1 : 0);
		excerpts.push(excerpt);
	}
	return excerpts.join('\n');
}
