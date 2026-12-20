import { z } from 'zod';
import { RUN_ID_PATTERN, sha256 } from './contracts/primitives.ts';
import { Hash, RelPath, UniqueStrings } from './contracts/quality-primitives.ts';
import { SdlcError } from './errors.ts';
import { PilotPlanningManifestSchema } from './pilot-planning-manifest.ts';

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/);
const RunId = z.string().regex(RUN_ID_PATTERN);
const deniedSegments = new Set(['.git', '.ssh', '.codex', '.npmrc', '.gitconfig', '.cache', '.pnpm', 'node_modules']);
const File = RelPath.refine((value) => !/[*?[\]\t\r\n]/.test(value) &&
	!value.split('/').some((part) => deniedSegments.has(part.toLowerCase()) || /^\.env(?:\.|$)/i.test(part)));
const Vendor = z.enum(['openai', 'anthropic', 'google', 'xai', 'deepseek', 'meta']);
const Route = z.strictObject({ routeId: Id, profile: Id, model: Id, vendor: Vendor });
const ReviewRoute = Route.extend({ phase: z.enum(['spec', 'plan', 'review', 'qa']) });
const ArmBudget = z.strictObject({
	implementationMicrousd: z.number().int().positive(),
	qaMicrousd: z.number().int().positive(),
});
const ArmBudgets = z.strictObject({ api: ArmBudget, codex: ArmBudget });

function registrationFor(manifest: {
	policy: { effectivePolicyHash: string };
	budget: { scopeId: string; ceilingMicrousd: number; deadlineAtMs: number; armBudgets?: z.infer<typeof ArmBudgets> | undefined };
	api: { runId: string; routeId: string; profile: string };
	codex: { runId: string; routeId: string; profile: string };
	reviewRoutes: readonly { phase: string; routeId: string; profile: string }[];
}) {
	const member = (runId: string, phase: string, route: { routeId: string; profile: string }, mode: 'api-call' | 'cli-segment') =>
		({ runId, phase, routeId: route.routeId, profile: route.profile, mode });
	const { armBudgets } = manifest.budget;
	return {
		scopeId: manifest.budget.scopeId,
		policyHash: manifest.policy.effectivePolicyHash,
		ceilingMicrousd: manifest.budget.ceilingMicrousd,
		deadlineAtMs: manifest.budget.deadlineAtMs,
		...(armBudgets ? {
			phaseCeilings: (['api', 'codex'] as const).flatMap(arm => {
				const { runId } = manifest[arm];
				const limits = armBudgets[arm];
				return [
					{ runId, phase: 'implementation', ceilingMicrousd: limits.implementationMicrousd },
					{ runId, phase: 'qa', ceilingMicrousd: limits.qaMicrousd },
				];
			}),
		} : {}),
		members: [
			member(manifest.api.runId, 'implementation', manifest.api, 'api-call'),
			member(manifest.codex.runId, 'implementation', manifest.codex, 'cli-segment'),
			...[manifest.api, manifest.codex].flatMap(({ runId }) =>
				manifest.reviewRoutes.map((route) => member(runId, route.phase, route, 'api-call'))),
		],
	};
}

export const PilotActivationManifestSchema = z.strictObject({
	schemaVersion: z.literal('1.0.0'),
	planning: PilotPlanningManifestSchema,
	readablePaths: UniqueStrings(File).refine((paths) => paths.length > 0),
	policy: z.strictObject({
		path: File,
		baseFileSha256: Hash,
		effectivePolicyHash: Hash,
	}),
	budget: z.strictObject({
		scopeId: Id,
		registrationHash: Hash,
		deadlineAtMs: z.number().int().positive(),
		ceilingMicrousd: z.number().int().positive(),
		armBudgets: ArmBudgets.optional(),
	}),
	api: Route.extend({ runId: RunId }),
	codex: Route.extend({
		runId: RunId,
		credentialMode: z.literal('process-api-key'),
		version: z.string().regex(/^\d+\.\d+\.\d+$/),
		executableSha256: Hash,
		launchConfigHash: Hash,
	}),
	reviewRoutes: z.array(ReviewRoute).min(1).max(16),
}).superRefine((manifest, ctx) => {
	const add = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
	if (manifest.api.runId === manifest.codex.runId) add(['codex', 'runId'], 'pilot arms require distinct runs');
	if (manifest.api.vendor !== 'openai' || manifest.codex.vendor !== 'openai' || manifest.api.model !== manifest.codex.model) {
		add(['api', 'model'], 'both implementers must pin the same OpenAI model');
	}
	const bindings = new Set(manifest.reviewRoutes.map(({ phase, profile }) => `${phase}\0${profile}`));
	if (bindings.size !== manifest.reviewRoutes.length || !manifest.reviewRoutes.some(({ phase }) => phase === 'qa') ||
		manifest.reviewRoutes.some(({ vendor }) => vendor === 'openai')) {
		add(['reviewRoutes'], 'review phase/profile bindings must be unique, include QA, and use non-OpenAI vendors');
	}
	const { armBudgets, ceilingMicrousd } = manifest.budget;
	if (armBudgets && (manifest.planning.schemaVersion !== '2.0.0' ||
		manifest.reviewRoutes.length !== 1 || manifest.reviewRoutes[0]?.phase !== 'qa' ||
		Object.values(armBudgets).flatMap(arm => Object.values(arm)).reduce((sum, limit) => sum + BigInt(limit), 0n) > BigInt(ceilingMicrousd))) {
		add(['budget', 'armBudgets'], 'separate arm budgets require a task pair with only QA and must fit the scope ceiling');
	}
	const prefixes = manifest.planning.allowedPathPrefixes;
	if (manifest.readablePaths.some((file) => !prefixes.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)))) {
		add(['readablePaths'], 'read scope cannot widen the authorized path prefixes');
	}
	if (manifest.budget.registrationHash !== sha256(registrationFor(manifest))) {
		add(['budget', 'registrationHash'], 'registration hash must bind the exact shared member set and budget');
	}
});

export type PilotActivationManifest = z.infer<typeof PilotActivationManifestSchema>;

export function validatePilotActivationManifest(input: unknown): PilotActivationManifest {
	const result = PilotActivationManifestSchema.safeParse(input);
	if (!result.success) {
		const issue = result.error.issues[0];
		throw new SdlcError('INVALID_CONTRACT', `Invalid pilot activation manifest: ${issue?.path.join('.') || '<root>'}: ${issue?.message}`);
	}
	return result.data;
}

export function hashPilotActivationManifest(input: unknown): string {
	return sha256(validatePilotActivationManifest(input));
}

export function pilotActivationRegistration(manifest: Omit<PilotActivationManifest, 'budget'> & {
	budget: Omit<PilotActivationManifest['budget'], 'registrationHash'>;
}) {
	return registrationFor(manifest);
}
