import { z } from 'zod';
import { minimalActionSchema } from './tools.ts';

export const LEGACY_FILE_LIMIT = 16_384;
export const PILOT_FILE_LIMIT = 65_536;
export function canonicalPilotFixturePath(value: string): string {
	if (value.length > 512 || value !== value.trim() ||
		value.split('/').some((part) => !part || part.startsWith('.') ||
			['node_modules', 'dist', 'coverage'].includes(part)) ||
		/[\u0000-\u001f\\]/u.test(value)) throw new Error('Unapproved fixture path');
	return value;
}

export function validatePilotParityScope(readable: ReadonlySet<string>, authored: ReadonlySet<string>, prefixes: readonly string[]) {
	if (readable.size > 128 || authored.size > 32 ||
		[...readable].some((file) => !prefixes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`))) ||
		[...authored].some((file) => !readable.has(file))) throw new Error('Invalid parity fixture scope');
}

export const FIXTURE_READ = z.strictObject({ path: z.string().min(1).max(512) });
const OPTIONAL_LINE = z.number().int().positive().nullable();
export const PAGED_READ = FIXTURE_READ.extend({ start_line: OPTIONAL_LINE.optional(), end_line: OPTIONAL_LINE.optional() });
export function fixtureEditSchema(limit: number) {
	return FIXTURE_READ.extend({
		candidateRevision: z.number().int().nonnegative(),
		expectedFileHash: z.string().regex(/^[0-9a-f]{64}$/),
		change: z.strictObject({ kind: z.literal('replace'), content: z.string().max(limit) }),
	});
}
export const LIST_PATHS = z.strictObject({});
export const RUN_CHECK = z.strictObject({ candidateRevision: z.number().int().nonnegative() });

const parityTools = [
	['list_paths', 'List only the approved fixture paths', LIST_PATHS],
	['read_file', 'Read an approved file by 1-based lines; end_line is exclusive', PAGED_READ],
	['propose_edit', 'Replace an authored file using its observed hash and candidate revision', fixtureEditSchema(PILOT_FILE_LIMIT)],
	['run_check', 'Run the preconfigured offline check on an immutable candidate snapshot', RUN_CHECK],
] as const;

export function fixtureTools(parity: boolean) {
	const tools = parity ? parityTools : [
		['read_file', 'Read one approved fixture file', FIXTURE_READ],
		['propose_edit', 'Replace one authored fixture file', fixtureEditSchema(LEGACY_FILE_LIMIT)],
	] as const;
	return tools.map(([name, description, schema]) => ({ name, description, inputSchema: z.toJSONSchema(schema) }));
}

export const fixtureToolInstructions =
	'Implement the task using list_paths, read_file, propose_edit, and run_check. ' +
	'Read windows use 1-based lines and an exclusive end; null selects the default. ' +
	'Edits must use the current candidateRevision and exact file hash. ' +
	'Use run_check on the latest revision, and declare complete only after it passes.';

export function fixtureActionSchema() {
	const text = { type: 'string' };
	const integer = { type: 'integer' };
	const line = { anyOf: [integer, { type: 'null' }] };
	return minimalActionSchema([
		['list_paths', [], {}],
		['read_file', ['path', 'start_line', 'end_line'], { path: text, start_line: line, end_line: line }],
		['propose_edit', ['path', 'candidateRevision', 'expectedFileHash', 'change'], {
			path: text, candidateRevision: integer, expectedFileHash: text,
			change: {
				type: 'object', additionalProperties: false, required: ['kind', 'content'],
				properties: { kind: { type: 'string', enum: ['replace'] }, content: text },
			},
		}],
		['run_check', ['candidateRevision'], { candidateRevision: integer }],
	]);
}

export interface PilotFixtureToolSurface {
	readonly worktreeDir: string;
	readonly instructions: string;
	readonly schema: Record<string, unknown>;
	call(name: string, args: unknown): Promise<Record<string, unknown>>;
}
