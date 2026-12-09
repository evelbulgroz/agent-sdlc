import fs from 'node:fs';
import path from 'node:path';
import { relativePathProblem } from '../host/verification-preparation-schema.ts';

function normalized(relative: string): string {
	if (relativePathProblem(relative) || /[\0\r\n]/.test(relative)) throw new Error('Invalid output path');
	return relative.replace(/\/+$/, '');
}

function within(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/** Validate a private output tree; returns missing required paths, and rejects unsafe entries. */
export function validatePrerequisiteOutputs(
	root: string,
	outputPathPrefixes: readonly string[],
	requiredOutputs: readonly string[],
): string[] {
	const prefixes = outputPathPrefixes.map(normalized);
	const required = requiredOutputs.map(normalized);
	if (!prefixes.length || !required.length ||
		prefixes.some((prefix, index) => prefixes.some((other, otherIndex) =>
			index !== otherIndex && (prefix === other || prefix.startsWith(`${other}/`)))) ||
		required.some((entry) => !prefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}/`)))) {
		throw new Error('Invalid output declarations');
	}
	if (!fs.lstatSync(root).isDirectory()) throw new Error('Unsafe output root');
	const base = fs.realpathSync(root);
	const visit = (absolute: string, prefixRoot: string): void => {
		const stat = fs.lstatSync(absolute);
		if (stat.isSymbolicLink()) {
			const target = fs.readlinkSync(absolute);
			let actual: string;
			try { actual = fs.realpathSync(absolute); } catch { throw new Error('Unsafe output symlink'); }
			if (path.isAbsolute(target) || !within(path.resolve(path.dirname(absolute), target), prefixRoot) ||
				!within(actual, prefixRoot)) throw new Error('Unsafe output symlink');
		} else if (stat.isDirectory()) {
			for (const entry of fs.readdirSync(absolute, { encoding: 'buffer' })) {
				const name = entry.toString('utf8');
				if (!Buffer.from(name).equals(entry) || /[\0\r\n]/.test(name)) throw new Error('Unsafe output name');
				visit(path.join(absolute, name), prefixRoot);
			}
		} else if (!stat.isFile() || stat.nlink !== 1) {
			throw new Error('Unsafe output entry');
		}
	};
	for (const prefix of prefixes) {
		let current = base;
		let missing = false;
		for (const segment of prefix.split('/')) {
			current = path.join(current, segment);
			try {
				if (!fs.lstatSync(current).isDirectory()) throw new Error('Unsafe output directory');
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') { missing = true; break; }
				throw error;
			}
		}
		if (!missing) visit(current, current);
	}
	return [...new Set(required.filter((entry) => {
		try {
			fs.statSync(path.join(base, entry));
			return false;
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
			throw error;
		}
	}))].sort();
}
