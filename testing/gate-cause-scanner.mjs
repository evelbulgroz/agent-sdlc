import fs from 'node:fs';
import path from 'node:path';

export const SCANNED_FILES = ['host/command-evidence.ts', 'review/critic-review.ts', 'execution/isolated-prerequisites.ts'];

export function scannedFiles(root) {
	const pinned = fs.readdirSync(path.join(root, 'workflow'))
		.filter((name) => /^pinned-.*\.ts$/u.test(name) && !name.endsWith('.d.ts'))
		.map((name) => `workflow/${name}`);
	return [...pinned, ...SCANNED_FILES].sort();
}

function matchBrace(source, open) {
	let depth = 0;
	for (let i = open; i < source.length; i += 1) {
		if (source[i] === '{') depth += 1;
		else if (source[i] === '}' && (depth -= 1) === 0) return i;
	}
	return source.length - 1;
}

/** A catch keeps its cause when it forwards the bound error, or records a diagnostic with a code and a cause. */
export function findCatchSites(source) {
	const sites = [];
	for (const match of source.matchAll(/\bcatch\s*(?:\(\s*([A-Za-z_$][\w$]*)[^)]*\))?\s*\{/gu)) {
		const open = match.index + match[0].length - 1;
		const close = matchBrace(source, open);
		const body = source.slice(open + 1, close);
		const binding = match[1];
		const line = source.slice(0, match.index).split('\n').length;
		const excerpt = source.slice(Math.max(0, match.index - 70), Math.min(close + 1, match.index + 30)).replace(/\s+/gu, ' ').trim();
		let problem = null;
		const diagnostics = [...body.matchAll(/recordDiagnostic\(([\s\S]*?)\)\s*;/gu)];
		if (diagnostics.some((d) => !/\bcode\b/u.test(d[1]) || !/\bcause\b/u.test(d[1]))) problem = 'recordDiagnostic without code and cause';
		else if (diagnostics.length === 0 && (!binding || !new RegExp(`\\b${binding.replace(/\$/gu, '\\$')}\\b`, 'u').test(body))) {
			problem = binding ? 'caught error is never used' : 'catch drops the error';
		}
		sites.push({ line, excerpt, problem });
	}
	return sites;
}

export function scanSource(file, source) {
	return findCatchSites(source).filter((site) => site.problem).map((site) => ({ file, ...site }));
}

export function validateExceptions(root, exceptions, sources) {
	const errors = [];
	for (const entry of exceptions) {
		if (typeof entry.file !== 'string' || typeof entry.excerpt !== 'string' || !entry.excerpt.trim() || typeof entry.reason !== 'string' || !entry.reason.trim()) {
			errors.push(`whole-file or incomplete exception: ${JSON.stringify(entry)}`);
			continue;
		}
		const source = sources[entry.file] ?? fs.readFileSync(path.join(root, entry.file), 'utf8');
		const sites = findCatchSites(source).filter((site) => site.excerpt.includes(entry.excerpt));
		if (sites.length !== 1) errors.push(`exception excerpt matches ${sites.length} catches in ${entry.file}: ${entry.excerpt}`);
	}
	return errors;
}

export function unexcepted(violations, exceptions) {
	return violations.filter((v) => !exceptions.some((e) => e.file === v.file && v.excerpt.includes(e.excerpt)));
}
