import crypto from 'node:crypto';
import fs from 'node:fs';
import { citationRule, verificationBlock } from './ac-author-feedback.ts';
import { assertToolPathContained, safeCanonicalPath } from './tool-path-guards.ts';
import type { PilotFixtureToolSurface } from './pilot-fixture-tools.ts';

const IMPLEMENT_SENTENCE =
	'Implement the task in the worktree. Read, search, edit, and run the allowlisted pnpm command. Declare complete only when every file that must exist is on disk, every file that must be absent is absent, and the allowlisted command has passed.';

const COMPACT_WRITE_TOOLS: ReadonlySet<string> = new Set([
	'write_file',
	'replace_in_file',
	'replace_snapshot_range',
	'propose_edit',
	'delete_file',
]);

export interface MinimalPromptInput {
	readonly taskId?: string;
	readonly worktreeDir?: string;
	readonly specSummary?: string;
	readonly acceptanceCriteria?: readonly string[];
	readonly agentsMd?: string;
	readonly authoredPaths?: readonly string[];
	readonly removedPaths?: readonly string[];
	readonly targetedVerificationCommand?: readonly string[] | null;
	readonly verificationCommands?: readonly (readonly string[])[];
	readonly generatorCommand?: readonly string[] | null;
	readonly pilotFixtureTools?: PilotFixtureToolSurface;
	readonly [key: string]: unknown;
}

export interface MinimalToolCallRecord {
	readonly toolName?: string;
	readonly parameters?: Record<string, unknown>;
	readonly result?: Record<string, unknown> | null;
	readonly stepIndex?: number;
}

export function formatAllowlistedCommands(input: MinimalPromptInput = {}): string {
	const list: string[] = [];
	const pushCmd = (cmd: readonly string[] | null | undefined): void => {
		if (!Array.isArray(cmd) || cmd.length === 0) return;
		const text = cmd.join(' ');
		if (!list.includes(text)) list.push(text);
	};
	pushCmd(input.targetedVerificationCommand);
	for (const cmd of input.verificationCommands ?? []) pushCmd(cmd);
	pushCmd(input.generatorCommand);
	if (list.length === 0) return '';
	return `Allowlisted commands:\n${list.map((cmd) => `- ${cmd}`).join('\n')}`;
}

export function compactToolCallEntry(
	call: MinimalToolCallRecord | null | undefined,
	index: number,
	toolCalls: readonly MinimalToolCallRecord[] = [],
	input: MinimalPromptInput = {},
): string {
	const toolName = call?.toolName;
	const params = call?.parameters ?? {};
	const result = call?.result ?? {};
	if (toolName === 'propose_edit') return `${toolName} ${JSON.stringify({ path: params.path })}\n${JSON.stringify(result)}`;
	if (
		toolName === 'write_file' ||
		toolName === 'replace_in_file' ||
		toolName === 'replace_snapshot_range'
	) {
		const compactParams: Record<string, unknown> = { ...params };
		for (const field of ['content', 'old_string', 'new_string']) {
			const val = compactParams[field];
			if (typeof val === 'string') {
				compactParams[`${field}Bytes`] = Buffer.byteLength(val, 'utf8');
				delete compactParams[field];
			}
		}
		return `${toolName} ${JSON.stringify(compactParams)}\n${JSON.stringify(result)}`;
	}
	if (
		toolName === 'read_file' &&
		typeof params.path === 'string' &&
		typeof result?.content === 'string'
	) {
		const targetPath = safeCanonicalPath(params.path);
		const contentBytes = Buffer.byteLength(result.content, 'utf8');
		const hasAuthoredPaths = Array.isArray(input?.authoredPaths) && input.authoredPaths.length > 0;
		const earlyStart =
			typeof result.shownStartLine === 'number'
				? result.shownStartLine
				: typeof params.start_line === 'number'
					? params.start_line
					: 1;
		const earlyEnd =
			typeof result.shownEndLine === 'number'
				? result.shownEndLine
				: typeof params.end_line === 'number'
					? params.end_line
					: Number.MAX_SAFE_INTEGER;
		const superseded = toolCalls.slice(index + 1).some((later) => {
			const laterPath = safeCanonicalPath(later?.parameters?.path);
			if (!laterPath || laterPath !== targetPath) return false;
			if (later?.result?.error || later?.result?.code) return false;
			if (later?.toolName && COMPACT_WRITE_TOOLS.has(later.toolName)) return true;
			if (later?.toolName === 'read_file' && (contentBytes > 64 || hasAuthoredPaths)) {
				const laterStart =
					typeof later?.result?.shownStartLine === 'number'
						? later.result.shownStartLine
						: typeof later?.parameters?.start_line === 'number'
							? later.parameters.start_line
							: 1;
				const laterEnd =
					typeof later?.result?.shownEndLine === 'number'
						? later.result.shownEndLine
						: typeof later?.parameters?.end_line === 'number'
							? later.parameters.end_line
							: Number.MAX_SAFE_INTEGER;
				return laterStart <= earlyStart && laterEnd >= earlyEnd;
			}
			return false;
		});
		if (superseded) {
			const compactResult = {
				...result,
				content: `[collapsed: superseded by later tool call on ${targetPath}]`,
			};
			return `${toolName} ${JSON.stringify(params)}\n${JSON.stringify(compactResult)}`;
		}
	}
	return `${String(toolName)} ${JSON.stringify(params)}\n${JSON.stringify(result)}`;
}

function canonicalPaths(values: readonly string[] | undefined): string[] {
	const seen = new Set<string>();
	const paths: string[] = [];
	for (const rawPath of values ?? []) {
		const relPath = safeCanonicalPath(rawPath);
		if (!relPath || seen.has(relPath)) continue;
		seen.add(relPath);
		paths.push(relPath);
	}
	return paths;
}

function fileIsOnDisk(worktreeDir: string | undefined, relPath: string): boolean {
	if (!worktreeDir) return false;
	try {
		const resolved = assertToolPathContained(worktreeDir, relPath);
		return fs.existsSync(resolved) && fs.statSync(resolved).isFile();
	} catch {
		return false;
	}
}

export function formatTaskBoundary(input: MinimalPromptInput = {}): string {
	const authored = canonicalPaths(input.authoredPaths);
	const removed = canonicalPaths(input.removedPaths);
	const worktreeDir = typeof input.worktreeDir === 'string' ? input.worktreeDir : undefined;
	const lines = ['### Task boundary'];
	if (authored.length === 0) {
		lines.push('Files that must exist: (none).');
	} else {
		lines.push(`Files that must exist: ${authored.join(', ')}`);
		const missing = authored.filter((relPath) => !fileIsOnDisk(worktreeDir, relPath));
		lines.push(`Not on disk: ${missing.length === 0 ? '(none).' : missing.join(', ')}`);
	}
	if (removed.length > 0) lines.push(`Files that must be absent: ${removed.join(', ')}`);
	return lines.join('\n');
}

export function formatWorkingSetBlock(input: MinimalPromptInput = {}): string | null {
	const paths = canonicalPaths(input.authoredPaths);
	if (paths.length === 0) return null;
	if (!input.worktreeDir || typeof input.worktreeDir !== 'string') return null;
	const entries: string[] = [];
	for (const relPath of paths) {
		if (!fileIsOnDisk(input.worktreeDir, relPath)) {
			entries.push(`File: ${relPath} (missing)`);
			continue;
		}
		const resolved = assertToolPathContained(input.worktreeDir, relPath);
		const content = fs.readFileSync(resolved, 'utf8');
		const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
		const totalLines = content.split('\n').length;
		entries.push(`File: ${relPath} (expected_file_hash: ${hash}, totalLines: ${totalLines})`);
	}
	if (entries.length === 0) return null;
	return `### Working set\n${entries.join('\n\n')}`;
}

function taskOpening(input: MinimalPromptInput, instructions: string, boundary: string, commands = ''): string {
	const criteria = (input.acceptanceCriteria ?? [])
		.map((item, index) => `${index + 1}. ${item}`)
		.join('\n');
	return [
		instructions, `Task: ${String(input.taskId ?? '')}`, boundary, input.specSummary ?? '',
		commands, criteria, citationRule(input.acceptanceCriteria), input.agentsMd ?? '',
	].filter((part) => part !== '').join('\n');
}

export function pilotStagePrompt(input: MinimalPromptInput, instructions: string): string {
	const boundary = formatTaskBoundary(input);
	return [taskOpening(input, instructions, boundary), boundary].join('\n');
}

export function promptBlocks(
	input: MinimalPromptInput,
	feedback = '',
	toolCalls: readonly MinimalToolCallRecord[] = [],
): string[] {
	const commandsSection = input.pilotFixtureTools ? '' : formatAllowlistedCommands(input);
	const boundary = formatTaskBoundary(input);
	const blocks = [taskOpening(input, input.pilotFixtureTools?.instructions ?? IMPLEMENT_SENTENCE, boundary, commandsSection)];
	for (let index = 0; index < toolCalls.length; index += 1) {
		const body = compactToolCallEntry(toolCalls[index], index, toolCalls, input);
		blocks.push(index === 0 ? `### Tool results\n${body}` : body);
	}
	const workingSetBlock = input.pilotFixtureTools ? null : formatWorkingSetBlock(input);
	if (workingSetBlock) blocks.push(workingSetBlock);
	blocks.push(boundary);
	if (feedback) blocks.push(verificationBlock(feedback, toolCalls));
	return blocks;
}
