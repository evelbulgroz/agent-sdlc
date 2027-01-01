// Recovers the two files of a jscpd clone by rescanning the caller paths, so a quality card can name both authors.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GitCliFn } from './git-manager.ts';

const RESCAN_TIMEOUT_MS = 120_000;
const RESCAN_MAX_BUFFER = 1024 * 1024;
const REPORT_MAX_BYTES = 16 * 1024 * 1024;

export interface CloneDuplicate {
	readonly firstFile?: { readonly name?: unknown } | null;
	readonly secondFile?: { readonly name?: unknown } | null;
}

function normalizeMember(entry: string): string {
	const normalized = path.posix.normalize(entry.replaceAll('\\', '/'));
	return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

// Returns a worktree-relative POSIX path, or null when the name is not a string or leaves the worktree.
export function relativeToWorktree(worktreeDir: string, name: unknown): string | null {
	if (typeof name !== 'string' || name.length === 0) return null;
	const relative = path.relative(worktreeDir, path.resolve(worktreeDir, name)).split(path.sep).join('/');
	if (relative.length === 0 || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return null;
	return relative;
}

export function selectClonePairPaths(
	callerPaths: readonly string[],
	duplicates: readonly CloneDuplicate[],
): readonly string[] | null {
	const members = new Set(callerPaths.map(normalizeMember));
	const selected = new Set<string>();
	for (const duplicate of duplicates) {
		const first = typeof duplicate?.firstFile?.name === 'string' ? normalizeMember(duplicate.firstFile.name) : null;
		const second = typeof duplicate?.secondFile?.name === 'string' ? normalizeMember(duplicate.secondFile.name) : null;
		if (first === null || second === null) continue;
		if (!members.has(first) && !members.has(second)) continue;
		selected.add(first);
		selected.add(second);
	}
	return selected.size === 0 ? null : [...selected].sort();
}

function isContainedCallerPath(entry: string): boolean {
	if (entry.length === 0 || path.isAbsolute(entry) || entry.includes('\0')) return false;
	return !entry.replaceAll('\\', '/').split('/').includes('..');
}

function scanTargets(worktreeDir: string, callerPaths: readonly string[]): string[] {
	const targets = new Set<string>();
	for (const entry of callerPaths) {
		if (!isContainedCallerPath(entry)) continue;
		const relative = relativeToWorktree(worktreeDir, entry);
		if (relative === null) continue;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(path.join(worktreeDir, relative));
		} catch {
			continue;
		}
		if (stat.isDirectory()) targets.add(relative);
		else if (stat.isFile()) {
			const parent = path.posix.dirname(relative);
			if (parent !== '.') targets.add(parent);
		}
	}
	return [...targets].sort();
}

function exitStatus(error: unknown): number | null {
	if (typeof error !== 'object' || error === null || !('status' in error)) return null;
	return typeof error.status === 'number' ? error.status : null;
}

// Returns the clone pair files, or null when the rescan yields no usable pair. Never throws for rescan failures.
export function rescanClonePairPaths(
	execCli: GitCliFn,
	worktreeDir: string,
	callerPaths: readonly string[],
): readonly string[] | null {
	const targets = scanTargets(worktreeDir, callerPaths);
	if (targets.length === 0) return null;
	let outputDir: string | null = null;
	try {
		outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sdlc-jscpd-'));
		try {
			execCli('pnpm', ['exec', 'jscpd', '--config', 'tools/quality/jscpd.json', '--output', outputDir, '--', ...targets], {
				cwd: worktreeDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
				timeout: RESCAN_TIMEOUT_MS, maxBuffer: RESCAN_MAX_BUFFER,
			});
		} catch (error: unknown) {
			if (exitStatus(error) !== 1) return null;
		}
		const reportPath = path.join(outputDir, 'jscpd-report.json');
		if (fs.statSync(reportPath).size > REPORT_MAX_BYTES) return null;
		const report: unknown = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
		if (typeof report !== 'object' || report === null || !('duplicates' in report) || !Array.isArray(report.duplicates)) return null;
		const duplicates: CloneDuplicate[] = [];
		for (const entry of report.duplicates) {
			const first = relativeToWorktree(worktreeDir, entry?.firstFile?.name);
			const second = relativeToWorktree(worktreeDir, entry?.secondFile?.name);
			if (first !== null && second !== null) duplicates.push({ firstFile: { name: first }, secondFile: { name: second } });
		}
		return selectClonePairPaths(callerPaths, duplicates);
	} catch {
		return null;
	} finally {
		if (outputDir !== null) fs.rmSync(outputDir, { recursive: true, force: true });
	}
}
