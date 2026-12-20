import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SdlcError } from '../../policy/errors.ts';
import { assertPilotSmokePolicy, PILOT_SMOKE_PROBE as probe, pilotSmokeApiRequest,
	preparePilotSmokeManifest } from '../../policy/pilot-smoke-manifest.ts';
import { assertPilotBasePolicy } from '../../workflow/pilot-base-policy.ts';
import { runPilotSmokePair } from '../../workflow/pilot-smoke-runner.ts';
import { type ParsedArguments, requiredValue } from '../arguments.ts';
import { readCleanSmokeCommit, readSmokeManifest, smokeGit } from './pilot-smoke-preflight.ts';

const engineRoot = fileURLToPath(new URL('../../', import.meta.url));
const ceiling = 100_000;
const validityMs = 20 * 60_000;
const version = '0.178.0';
const billingWarning = 'The estimated USD 0.10 reservation ceiling is not a hard provider billing cap.';
type Runner = Parameters<typeof runPilotSmokePair>[0];
type Binding = Parameters<Runner['executeApi']>[0];
type Pins = Awaited<ReturnType<Runner['measure']>>;
type Measurement = { pins: Pins; executableSha256: string; companionSha256: string };
type OwnerOptions = {
	policyPath: string; apiRequest: ReturnType<typeof pilotSmokeApiRequest>; apiRoute: string; model: string;
	version: string; binary: string;
	segment: { prompt: string; reasoningEffort: 'low'; structuredOutputSchema: typeof probe.outputSchema };
};
interface Owner {
	stateRoot: string;
	measure(): Promise<Measurement>;
	activate(): Pick<Runner, 'register' | 'inspect' | 'compare'> & {
		executeApi(binding: Binding, measured: Measurement): Promise<boolean>;
		executeCodex(binding: Binding, measured: Measurement): Promise<boolean>;
	};
}

async function createContext(parsed: ParsedArguments, api: { runId: string; operationId: string },
	expected?: ReturnType<typeof preparePilotSmokeManifest>['manifest']) {
	const governorRoot = path.resolve(requiredValue(parsed, '--governor-root'));
	const binary = path.resolve(requiredValue(parsed, '--codex-binary'));
	const git = smokeGit();
	const readSources = () => ({
		engineCommit: readCleanSmokeCommit(git, engineRoot, 'engine source'),
		governorCommit: readCleanSmokeCommit(git, governorRoot, 'governor'),
	});
	const sources = readSources();
	if (expected && (sources.engineCommit !== expected.sources.engineCommit || sources.governorCommit !== expected.sources.governorCommit)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke source commits differ from the approved revisions');
	}
	const policyPath = path.join(governorRoot, probe.policyPath);
	const backendPath = 'governor/pilot-live-smoke.ts';
	const backend = path.join(governorRoot, backendPath);
	let owner: Owner;
	try {
		if (!fs.lstatSync(backend).isFile()) throw new TypeError('Expected a regular governor source file');
		assertPilotBasePolicy(governorRoot, git, sources.governorCommit, {
			path: backendPath, baseFileSha256: createHash('sha256').update(fs.readFileSync(backend)).digest('hex'),
		});
		const factory = (await import(pathToFileURL(backend).href)).createLiveSmokeOwner as
			| ((options: OwnerOptions) => Owner) | undefined;
		if (typeof factory !== 'function') throw new TypeError('Missing live smoke owner');
		owner = factory({ policyPath, binary, version, model: probe.model, apiRoute: probe.apiRoute,
			apiRequest: pilotSmokeApiRequest(api), segment: {
				prompt: probe.prompt, structuredOutputSchema: probe.outputSchema, reasoningEffort: probe.reasoningEffort,
			} });
	} catch (error) {
		throw new SdlcError('GOVERNOR_UNAVAILABLE', 'Pinned governor source does not provide the live smoke owner', {}, { cause: error });
	}
	async function measure() {
		const now = readSources();
		if (now.engineCommit !== sources.engineCommit || now.governorCommit !== sources.governorCommit) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke source revisions changed during measurement');
		}
		const measured = await owner.measure();
		assertPilotSmokePolicy(assertPilotBasePolicy(governorRoot, git, sources.governorCommit, {
			path: probe.policyPath, baseFileSha256: measured.pins.policyFileSha256,
		}));
		if (expected && (expected.codex.executableSha256 !== measured.executableSha256 ||
			expected.codex.companionSha256 !== measured.companionSha256)) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke binaries differ from the approved pins');
		}
		return measured;
	}
	return { sources, owner, measure };
}

export async function pilotSmokePrepare(parsed: ParsedArguments) {
	const id = `${new Date().toISOString().slice(0, 10)}-smoke-${randomUUID()}`;
	const api = { runId: `${id}-api`, operationId: 'smoke-api' };
	const { sources, measure } = await createContext(parsed, api);
	const measured = await measure();
	const { apiInputHash, apiReserve, codexInputHash, launchConfigHash, policyFileSha256, effectivePolicyHash } = measured.pins;
	const now = Date.now();
	const prepared = preparePilotSmokeManifest({
		kind: 'pilot-smoke', schemaVersion: '1.0.0', sources,
		policy: { fileSha256: policyFileSha256, effectivePolicyHash },
		budget: { scopeId: id, ceilingEstimatedMicrousd: ceiling, deadlineAtMs: now + validityMs, acceptEstimatedNotHardBillingCap: true },
		api: { ...api, inputHash: apiInputHash, reserveEstimatedMicrousd: apiReserve },
		codex: { runId: `${id}-codex`, operationId: 'smoke-codex', inputHash: codexInputHash,
			reserveEstimatedMicrousd: ceiling - apiReserve, version, launchConfigHash,
			executableSha256: measured.executableSha256, companionSha256: measured.companionSha256 },
	}, now);
	return { ...prepared, status: 'approval-required', scoreable: false, providerOperations: 0, billingWarning,
		message: `No launch authorized. Review and separately approve the manifest digest: ${prepared.manifestHash}` };
}

export async function pilotSmokeRun(parsed: ParsedArguments) {
	const approvedHash = requiredValue(parsed, '--approved-hash');
	const { manifest } = preparePilotSmokeManifest(readSmokeManifest(requiredValue(parsed, '--file')), Date.now(), approvedHash);
	if (manifest.budget.ceilingEstimatedMicrousd !== ceiling || manifest.budget.deadlineAtMs - Date.now() > validityMs ||
		manifest.codex.version !== version) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke approval is outside the fixed budget, deadline or Codex version');
	}
	const { measure, owner } = await createContext(parsed, manifest.api, manifest);
	let measured: Measurement | undefined;
	const current = () => {
		if (!measured) throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke runtime measurement is missing');
		return measured;
	};
	let live: ReturnType<Owner['activate']> | undefined;
	const active = () => {
		if (!live) throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke runtime is not activated');
		return live;
	};
	const result = await runPilotSmokePair({
		manifest, approvedHash,
		async measure() { measured = await measure(); return measured.pins; },
		register(registration) { live = owner.activate(); return live.register(registration); },
		inspect: scope => active().inspect(scope),
		executeApi: binding => active().executeApi(binding, current()),
		executeCodex: binding => active().executeCodex(binding, current()),
		compare: binding => active().compare(binding),
	});
	return { ...result, stateRoot: owner.stateRoot, billingWarning, message: `Smoke result: ${result.status} (not scoreable).` };
}
