import fs from 'node:fs';
import path from 'node:path';
import { SdlcError } from '../policy/errors.ts';
import { EXECUTOR_INLINE_BYTE_CAP, EXECUTOR_PAGE_DIR } from './tool-read.ts';

const HEAD_LINES = 40;
const TAIL_LINES = 120;
const WINDOW_LIMIT = HEAD_LINES + TAIL_LINES;
const READ_MARGIN = 80;

export interface VerificationPageInput {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
	readonly worktreeDir: string;
	readonly name?: unknown;
}

export interface VerificationPageResult {
	readonly text: string;
	readonly byteLength: number;
	readonly pagedPath: string | null;
}

function streamWindow(lines: readonly string[]): string {
	if (lines.length > WINDOW_LIMIT) {
		const omittedEnd = lines.length - TAIL_LINES;
		return [
			...lines.slice(0, HEAD_LINES),
			`Lines 41-${omittedEnd} are omitted.`,
			...lines.slice(-TAIL_LINES),
		].join('\n');
	}
	return [...lines.slice(0, HEAD_LINES), ...lines.slice(-TAIL_LINES)].join('\n');
}

function repairSentence(exitCode: number, pagePath: string, lineCount: number): string {
	const base = `The worktree already contains this attempt's writes. Command exited ${exitCode}. Full output: ${pagePath} (${lineCount} lines).`;
	if (lineCount <= WINDOW_LIMIT) return base;
	const omittedEnd = lineCount - TAIL_LINES;
	const tailStart = lineCount - TAIL_LINES + 1;
	const readFrom = Math.max(HEAD_LINES + 1, tailStart - READ_MARGIN);
	const readTo = tailStart - 1;
	return `${base} Lines 41-${omittedEnd} are omitted. Read ${pagePath} from line ${readFrom} through line ${readTo} before changing a file.`;
}

function modelText(
	stdout: string,
	stderr: string,
	exitCode: number,
	pagePath: string,
	lineCount: number,
): string {
	const parts = [repairSentence(exitCode, pagePath, lineCount), pagePath];
	if (stderr.length === 0) {
		parts.push(streamWindow(stdout.split('\n')));
	} else if (stdout.length === 0) {
		parts.push('stderr', streamWindow(stderr.split('\n')));
	} else {
		parts.push(
			'stdout',
			streamWindow(stdout.split('\n')),
			'stderr',
			streamWindow(stderr.split('\n')),
		);
	}
	return parts.join('\n');
}

export function presentVerificationPage({
	stdout,
	stderr,
	exitCode,
	worktreeDir,
	name,
}: VerificationPageInput): VerificationPageResult {
	const combined = `${stdout}${stderr}`;
	const byteLength = Buffer.byteLength(combined, 'utf8');
	if (byteLength <= EXECUTOR_INLINE_BYTE_CAP) {
		return { text: combined, byteLength, pagedPath: null };
	}
	const safeName =
		String(name ?? 'page')
			.replace(/[^a-zA-Z0-9._-]+/g, '-')
			.slice(0, 80) || 'page';
	const rel = `${EXECUTOR_PAGE_DIR}/${safeName}.txt`;
	const absolute = path.join(worktreeDir, ...rel.split('/'));
	try {
		fs.mkdirSync(path.dirname(absolute), { recursive: true });
		fs.writeFileSync(absolute, combined, 'utf8');
	} catch (error) {
		if (error instanceof SdlcError) throw error;
		const msg = error instanceof Error ? error.message : String(error);
		throw new SdlcError('TASK_EXECUTION_FAILED', `page-write-failed: ${msg}`, { path: rel });
	}
	return {
		text: modelText(stdout, stderr, exitCode, rel, combined.split('\n').length),
		byteLength,
		pagedPath: rel,
	};
}
