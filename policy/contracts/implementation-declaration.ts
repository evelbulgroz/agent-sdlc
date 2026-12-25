import { z } from 'zod';

export const ImplementationRouteIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
export const ExactImplementationPathSchema = z.string().min(1).max(4096).refine(value =>
	value === value.normalize('NFC') && !/[\\:*?[\]\u0000-\u001f\u007f]/u.test(value) &&
	value.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git'),
	'Expected a canonical exact repository-relative path');

export const TaskImplementationDeclarationSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	edits: z.array(z.strictObject({
		path: ExactImplementationPathSchema, mode: z.enum(['create-text', 'replace-text']),
	}).readonly()).min(1).max(64).refine(edits => new Set(edits.map(edit => edit.path)).size === edits.length).readonly(),
	checkIds: z.array(ImplementationRouteIdSchema).min(1).max(64)
		.refine(ids => new Set(ids).size === ids.length).readonly(),
}).readonly();
export type TaskImplementationDeclaration = z.infer<typeof TaskImplementationDeclarationSchema>;

export function implementationEditsMatch(
	declaration: TaskImplementationDeclaration, authoredPaths: readonly string[] | undefined,
): boolean {
	const uniquePaths = new Set(authoredPaths);
	return authoredPaths !== undefined && uniquePaths.size === authoredPaths.length &&
		uniquePaths.size === declaration.edits.length && declaration.edits.every(edit => uniquePaths.has(edit.path));
}
