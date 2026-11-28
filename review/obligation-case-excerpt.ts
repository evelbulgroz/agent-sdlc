import { caseIdsInTitle, staticTestTitles, type StaticTestTitle } from '../acceptance/test-titles.ts';
import { extractBraced } from './brace-span.ts';
import type { TouchedTestFileObject } from './excerpt-extractor.ts';
import { SdlcError } from '../policy/errors.ts';

function quotedTitle(title: string): string {
	if (!title.includes('"')) return `"${title}"`;
	if (!title.includes("'")) return `'${title}'`;
	if (!title.includes('`')) return `\`${title}\``;
	return `"${title.replaceAll('"', "'").replaceAll('`', "'")}"`;
}

/** Rewrites the call with the rendered title so the excerpt contains `@case ID`. */
function excerptSlice(source: string, hit: StaticTestTitle): string {
	const rest = callbackSlice(source, hit.index + hit.length);
	const closing = source.slice(hit.index + hit.length + rest.length).match(/^[ \t]*\)[ \t]*;?/)?.[0] ?? '';
	return `test(${quotedTitle(hit.title)}${rest}${closing}`;
}

function callbackSlice(source: string, fromIndex: number): string {
	const rest = source.slice(fromIndex);
	const brace = rest.indexOf('{');
	const arrow = rest.indexOf('=>');
	if (arrow !== -1 && (brace === -1 || arrow < brace)) {
		const after = rest.slice(arrow + 2);
		const trimmed = after.trimStart();
		const pad = after.length - trimmed.length;
		if (trimmed.startsWith('{')) {
			const open = fromIndex + arrow + 2 + pad;
			return source.slice(fromIndex, open + extractBraced(source, open).length);
		}
		const lineEnd = trimmed.indexOf('\n');
		const end = fromIndex + arrow + 2 + pad + (lineEnd === -1 ? trimmed.length : lineEnd);
		return source.slice(fromIndex, end);
	}
	if (brace === -1) return rest.slice(0, 500);
	const open = fromIndex + brace;
	return source.slice(fromIndex, open + extractBraced(source, open).length);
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
	for (const hit of staticTestTitles(source)) {
		if (hit.unresolved) continue;
		const cited = caseIdsInTitle(hit.title).filter((id) => requested.has(id));
		if (cited.length === 0) continue;
		const callback = callbackSlice(source, hit.index + hit.length);
		if (!callback.includes('expect(') && !callback.includes('assert')) continue;
		for (const id of cited) found.add(id);
		slices.push(excerptSlice(source, hit));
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

function fitCallback(text: string, caseId: string, budget: number): string {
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
