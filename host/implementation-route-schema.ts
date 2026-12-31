import { containsSensitiveCredential } from '@evelbulgroz/model-usage-govenor/sanitize-failure-text';
import { z } from 'zod';
import {
	ImplementationArtifactKindSchema, ImplementationChecksSchema, ImplementationCredentialModeSchema,
	ImplementationReadablePathsSchema, ImplementationRouteIdSchema, ImplementationTransportSchema,
} from '../policy/contracts/run-authorization-schema.ts';

const checkArg = z.string().min(1).max(1024).refine(arg =>
	arg === arg.normalize('NFC') && !/[\u0000-\u001f\u007f]/u.test(arg) && !containsSensitiveCredential(arg));
const checkCommands = z.array(z.strictObject({
	checkId: ImplementationRouteIdSchema,
	argv: z.tuple([z.literal('pnpm'), checkArg]).rest(checkArg)
		.refine(argv => argv.length <= 32 && !containsSensitiveCredential(argv.join(' '))).readonly(),
}).readonly()).min(1).max(1024).refine(commands =>
	commands.every((command, index) => index === 0 || commands[index - 1].checkId < command.checkId),
	'Check command IDs must be unique and sorted').readonly();

const reservedPassEnv = new Set(['PATH', 'CI', 'LANG', 'TMPDIR']);
const passEnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u).superRefine((name, context) => {
	if (reservedPassEnv.has(name) || name.startsWith('CODEX_') || name.endsWith('_API_KEY')) {
		context.addIssue({ code: 'custom', message: `Host preflight cannot pass ${name}` });
	}
});
const hostPreflightSchema = z.strictObject({
	timeoutMs: z.number().int().min(1000).max(1_800_000),
	passEnv: z.array(passEnvName).max(32).refine(names =>
		names.every((name, index) => index === 0 || names[index - 1] < name), 'passEnv names must be unique and sorted'),
});

const routeCapability = z.strictObject({
	routeId: ImplementationRouteIdSchema,
	profile: ImplementationRouteIdSchema.refine(profile => profile !== 'agent-sdlc-default' && profile !== 'critic-review',
		'An implementation route requires a distinct implementation profile'),
	transport: ImplementationTransportSchema,
	runtimeDigest: z.string().regex(/^[a-f0-9]{64}$/),
	credential: z.strictObject({
		mode: ImplementationCredentialModeSchema,
		slot: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
	}),
	maxCostCeilingMicrousd: z.number().int().positive(),
	checkCommands: checkCommands.optional(),
	hostPreflight: hostPreflightSchema.optional(),
	dataScope: z.strictObject({
		readablePaths: ImplementationReadablePathsSchema,
		artifactKinds: z.array(ImplementationArtifactKindSchema).max(64)
			.refine(kinds => kinds.every((kind, index) => index === 0 || kinds[index - 1] < kind)),
		checks: ImplementationChecksSchema,
	}),
}).refine(route => {
	const ids = new Set(route.dataScope.checks.map(check => check.checkId));
	return route.checkCommands?.every(command => ids.has(command.checkId)) ?? true;
}, { path: ['checkCommands'], message: 'A check command requires a matching dataScope.checks entry' }).transform(route => {
	if (route.hostPreflight !== undefined) return route;
	const { hostPreflight: _omitted, ...rest } = route;
	return rest as typeof route;
});
export type ImplementationRouteCapability = z.infer<typeof routeCapability>;

export const ImplementationRoutesSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	routes: z.array(routeCapability).min(1).max(32)
		.refine(routes => new Set(routes.map(route => route.routeId)).size === routes.length, 'Duplicate route ID'),
});
