import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { SdlcError } from '../policy/errors.ts';
import { resolveLocalPolicyPath } from '../policy/local-policy-fingerprint.ts';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';

const GOVERNOR_PORT_VERSION = '1.0.0';
const DEFAULT_GOVERNOR_FILE = fileURLToPath(import.meta.resolve('@evelbulgroz/model-usage-govenor'));

export interface GovernorRouteIdentity {
	readonly routeId: string;
	readonly provider: string;
	readonly model: string;
	readonly canonicalVendor: string;
}

export interface GovernorPortResult {
	readonly schemaVersion: string;
	readonly synthetic: boolean;
	readonly output: unknown;
	readonly operationId: string;
	readonly replayed: boolean;
	readonly usageRecordIds: readonly string[];
	readonly attempts: number;
	readonly attemptedRoutes: readonly GovernorRouteIdentity[];
	readonly effectiveStrategy?: string;
	readonly selectedQualityTier?: number;
	readonly counterfactualTier2CostMicrousd?: number | null;
	readonly route: GovernorRouteIdentity | null;
}

export type GovernorExecuteFn = (
	request: unknown,
	options?: Record<string, unknown>,
) => Promise<unknown>;

export type GovernorAssessFn = (
	request: unknown,
	options?: Record<string, unknown>,
) => Promise<unknown>;

export interface RepositoryModelGovernorOptions {
	execute?: unknown;
	assessReservation?: unknown;
	executeOptions?: Record<string, unknown>;
	governorPath?: string;
	portVersion?: string;
	rootDir?: string;
	policyPath?: string;
	localPolicyPath?: string | null;
	pilotApi?: {
		readonly scopeId: string;
		readonly registrationHash: string;
		readonly routes: readonly { readonly phase: string; readonly profile: string; readonly routeId: string }[];
	};
}

export class RepositoryModelGovernor {
	executeOperation: GovernorExecuteFn | null;
	assessReservation: GovernorAssessFn | null;
	readonly executeOptions: Record<string, unknown>;
	readonly governorPath: string;
	readonly portVersion: string;
	readonly synthetic: boolean;
	readonly #pilotApi: RepositoryModelGovernorOptions['pilotApi'];

	constructor({
		execute,
		assessReservation,
		executeOptions = {},
		governorPath = DEFAULT_GOVERNOR_FILE,
		portVersion = GOVERNOR_PORT_VERSION,
		rootDir,
		policyPath,
		localPolicyPath = null,
		pilotApi,
	}: RepositoryModelGovernorOptions = {}) {
		if (executeOptions.pilotApi !== undefined || (pilotApi && (execute !== undefined || assessReservation !== undefined))) {
			throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Pilot API requires a capability-checked governor entrypoint');
		}
		if (execute !== undefined && typeof execute !== 'function') {
			throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Model Usage Governor is unavailable');
		}
		this.executeOperation = typeof execute === 'function' ? (execute as GovernorExecuteFn) : null;
		this.assessReservation =
			typeof assessReservation === 'function' ? (assessReservation as GovernorAssessFn) : null;
		const resolvedHostPolicyPath =
			typeof localPolicyPath === 'string' && localPolicyPath.length > 0
				? path.resolve(localPolicyPath)
				: typeof rootDir === 'string' &&
					  rootDir.length > 0 &&
					  !process.env.MODEL_USAGE_DEFAULT_LOCAL_POLICY_PATH
					? resolveLocalPolicyPath(rootDir)
					: undefined;
		this.executeOptions =
			resolvedHostPolicyPath !== undefined &&
			executeOptions.localPolicyPath === undefined &&
			executeOptions.defaultLocalPolicyPath === undefined
				? { defaultLocalPolicyPath: resolvedHostPolicyPath, ...executeOptions }
				: executeOptions;
		if (policyPath !== undefined) this.executeOptions = { ...this.executeOptions, policyPath: path.resolve(policyPath) };
		this.#pilotApi = pilotApi ? structuredClone(pilotApi) : undefined;
		this.governorPath = governorPath;
		this.portVersion = portVersion;
		this.synthetic = false;
	}

	#optionsFor(request: unknown): Record<string, unknown> {
		if (!this.#pilotApi) return this.executeOptions;
		const operation = request && typeof request === 'object' ? request : null;
		const profile = operation && 'profile' in operation ? operation.profile : null;
		const attribution = operation && 'attribution' in operation ? operation.attribution : null;
		const phase = attribution && typeof attribution === 'object' && 'phase' in attribution ? attribution.phase : null;
		const matches = this.#pilotApi.routes.filter((route) => route.phase === phase && route.profile === profile);
		const pinned = matches[0];
		if (!pinned || matches.length !== 1) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'No unique approved pilot API route for the operation phase and profile');
		}
		return { ...this.executeOptions, pilotApi: {
			scopeId: this.#pilotApi.scopeId, registrationHash: this.#pilotApi.registrationHash, routeId: pinned.routeId,
		} };
	}

	async assertAvailable(): Promise<boolean> {
		if (this.portVersion !== GOVERNOR_PORT_VERSION) {
			throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Model Usage Governor port is incompatible');
		}
		if (this.executeOperation && typeof this.executeOperation !== 'function') {
			throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Model Usage Governor is unavailable');
		}
		if (!this.executeOperation) {
			if (!fs.existsSync(this.governorPath)) {
				throw new SdlcError(
					'GOVERNOR_UNAVAILABLE',
					`Model Usage Governor entrypoint not found: ${this.governorPath}`,
				);
			}
			try {
				const governorUrl = pathToFileURL(this.governorPath).href;
				const mod = (await import(governorUrl)) as Record<string, unknown>;
				if (this.#pilotApi && (mod.PILOT_API_VERSION !== '1.0.0' || typeof mod.assessReservation !== 'function')) {
					throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Model Usage Governor does not support shared pilot API reservations');
				}
				if (typeof mod.executeOperation !== 'function') {
					throw new SdlcError(
						'GOVERNOR_UNAVAILABLE',
						'Model Usage Governor does not export executeOperation',
					);
				}
				this.executeOperation = mod.executeOperation as GovernorExecuteFn;
			} catch (error: unknown) {
				if (error instanceof SdlcError) throw error;
				const msg =
					error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
						? error.message
						: String(error);
				throw new SdlcError(
					'GOVERNOR_UNAVAILABLE',
					`Failed to load Model Usage Governor: ${msg}`,
					{},
					{ cause: error },
				);
			}
		}
		return true;
	}

	getRunOperations(runId: string): Record<string, unknown> {
		const stateRoot =
			typeof this.executeOptions?.stateRoot === 'string' ? this.executeOptions.stateRoot : null;
		const ledgerPath = stateRoot
			? path.join(stateRoot, 'runs', `${runId}.json`)
			: path.join(REPOSITORY_ROOT, 'tools/.model-usage/runs', `${runId}.json`);
		if (!fs.existsSync(ledgerPath)) return {};
		try {
			const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8')) as {
				operations?: Record<string, unknown>;
			};
			return raw?.operations ?? {};
		} catch {
			return {};
		}
	}

	getRunUsageLedger(runId: string): unknown {
		const stateRoot = typeof this.executeOptions.stateRoot === 'string'
			? this.executeOptions.stateRoot : path.join(REPOSITORY_ROOT, 'tools/.model-usage');
		return new ModelUsageLedger({ stateRoot }).readEnvelope(runId);
	}

	async assertCanReserve(request: unknown): Promise<unknown> {
		const options = this.#optionsFor(request);
		let assess = this.assessReservation;
		if (typeof assess !== 'function') {
			await this.assertAvailable();
			const governorUrl = pathToFileURL(this.governorPath).href;
			const mod = (await import(governorUrl)) as Record<string, unknown>;
			if (typeof mod.assessReservation !== 'function') {
				throw new SdlcError(
					'GOVERNOR_UNAVAILABLE',
					'Model Usage Governor does not export assessReservation',
				);
			}
			assess = mod.assessReservation as GovernorAssessFn;
			this.assessReservation = assess;
		}
		try {
			return await assess(request, options);
		} catch (error: unknown) {
			if (error instanceof SdlcError) throw error;
			throw mapGovernorError(error);
		}
	}

	async execute(request: unknown): Promise<GovernorPortResult> {
		const options = this.#optionsFor(request);
		await this.assertAvailable();
		try {
			if (!this.executeOperation) {
				throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Model Usage Governor is unavailable');
			}
			const rawResult = await this.executeOperation(request, options);
			const result =
				rawResult && typeof rawResult === 'object' ? (rawResult as Record<string, unknown>) : null;
			if (!result || result.schemaVersion !== GOVERNOR_PORT_VERSION || result.status !== 'succeeded') {
				throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Governor returned an incompatible result');
			}
			const rawRoute =
				result.route && typeof result.route === 'object'
					? (result.route as Record<string, unknown>)
					: null;
			const rawAttemptedRoutes = Array.isArray(result.attemptedRoutes)
				? (result.attemptedRoutes as Record<string, unknown>[])
				: rawRoute
					? [rawRoute]
					: [];
			return Object.freeze({
				schemaVersion: GOVERNOR_PORT_VERSION,
				synthetic: false,
				output: result.output,
				operationId: String(result.operationId),
				replayed: Boolean(result.replayed),
				usageRecordIds: Object.freeze(
					Array.isArray(result.usageRecordIds) ? (result.usageRecordIds as string[]) : [],
				),
				attempts: typeof result.attempts === 'number' ? result.attempts : 1,
				attemptedRoutes: Object.freeze(
					rawAttemptedRoutes.map((route) =>
						Object.freeze({
							routeId: String(route.routeId),
							provider: String(route.provider),
							model: String(route.model),
							canonicalVendor: String(route.canonicalVendor),
						}),
					),
				),
				effectiveStrategy:
					typeof result.effectiveStrategy === 'string' ? result.effectiveStrategy : undefined,
				selectedQualityTier:
					typeof result.selectedQualityTier === 'number' ? result.selectedQualityTier : undefined,
				counterfactualTier2CostMicrousd:
					typeof result.counterfactualTier2CostMicrousd === 'number' ||
					result.counterfactualTier2CostMicrousd === null
						? result.counterfactualTier2CostMicrousd
						: undefined,
				route: rawRoute
					? Object.freeze({
							routeId: String(rawRoute.routeId),
							provider: String(rawRoute.provider),
							model: String(rawRoute.model),
							canonicalVendor: String(rawRoute.canonicalVendor),
						})
					: null,
			});
		} catch (error: unknown) {
			if (error instanceof SdlcError) throw error;
			throw mapGovernorError(error);
		}
	}
}

function mapGovernorError(error: unknown): SdlcError {
	const errObj =
		error && typeof error === 'object'
			? (error as { code?: unknown; message?: unknown; metadata?: unknown })
			: null;
	const metadata =
		errObj?.metadata && typeof errObj.metadata === 'object' && !Array.isArray(errObj.metadata)
			? (errObj.metadata as Record<string, unknown>)
			: {};
	const code = typeof errObj?.code === 'string' ? errObj.code : '';
	const message = typeof errObj?.message === 'string' ? errObj.message : '';
	switch (code) {
		case 'ERR_BUDGET_RESERVATION_DENIED':
		case 'ERR_TOKEN_BUDGET_EXCEEDED':
		case 'ERR_CALL_BUDGET_EXCEEDED':
		case 'ERR_COST_BUDGET_EXCEEDED': {
			const dimension = metadata.dimension ?? 'budget';
			const detail =
				metadata.limit !== undefined
					? ` (${metadata.reason ? `${String(metadata.reason)} ` : ''}${String(dimension)} exceeded: limit=${String(metadata.limit)}, requested=${String(metadata.requested ?? 'unknown')}, remaining=${String(metadata.remaining ?? 'unknown')})`
					: '';
			return new SdlcError(
				'GOVERNOR_BUDGET_DENIED',
				`Governor denied the operation budget${detail}`,
				metadata,
				{
					cause: error,
				},
			);
		}
		case 'ERR_CONCURRENCY_LIMIT':
		case 'ERR_OPERATION_IN_PROGRESS':
			return new SdlcError(
				'GOVERNOR_CONCURRENCY_DENIED',
				'Governor denied concurrent execution',
				metadata,
				{ cause: error },
			);
		case 'ERR_RUN_DEADLINE_EXPIRED':
			return new SdlcError(
				'GOVERNOR_RUN_DEADLINE_EXPIRED',
				message || 'Run deadline has expired',
				metadata,
				{ cause: error },
			);
		case 'ERR_ALL_ALLOWED_ROUTES_EXHAUSTED':
		case 'ERR_OPERATION_TIMEOUT':
			return new SdlcError(
				'GOVERNOR_ROUTES_EXHAUSTED',
				'No allowed governed model route completed',
				metadata,
				{ cause: error },
			);
		default:
			return new SdlcError(
				'GOVERNOR_UNAVAILABLE',
				message
					? `Model Usage Governor failed: ${message}`
					: 'Model Usage Governor failed before producing a valid result',
				metadata,
				{ cause: error },
			);
	}
}
