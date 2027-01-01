import { createHash } from 'node:crypto';
import path from 'node:path';
import {
	assessReservation, createImplementationGovernor, executeOperation,
	type CodexRuntimeConfiguration, type ImplementationGovernorOptions,
} from '@evelbulgroz/model-usage-govenor';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { canonicalJson, loadPolicy, type NormalizedOperationRequest } from '@evelbulgroz/model-usage-govenor/policy';
import { RepositoryModelGovernor } from '../adapters/model-governor.ts';
import { createLauncherHostCommand } from '../execution/host-command-environment.ts';
import { loadHostProfile } from '../host/host-profile.ts';
import { SdlcError } from '../policy/errors.ts';
import type { FrozenRouteWorkspacePort } from '../workflow/frozen-route-workspace.ts';
import { createPinnedLinuxRunners } from '../workflow/pinned-linux-runners.ts';
import type { PinnedGovernedQaPort } from '../workflow/pinned-qa-governor.ts';
import { runCli, type RunCliOptions } from './cli.ts';

export interface NativeCodexCliOptions {
	readonly rootDir: string;
	readonly stateRoot: string;
	readonly policyPath: string;
	readonly expectedPolicyDigest: string;
	readonly ledgerWrites: 'readers-upgraded';
	readonly codex: Readonly<CodexRuntimeConfiguration>;
	readonly pnpmDirectory?: string;
	readonly enableGovernedQa?: true;
	readonly signal: AbortSignal;
}

const deny = () => false;
const unconnected = () => Promise.reject(new SdlcError('OPERATION_NOT_PERMITTED', 'Registration cannot access a task bridge'));

function optionalHostCommand(rootDir: string, credentialEnv: string) {
	try {
		const optedIn = loadHostProfile(rootDir).implementationRoutes?.routes.some(route => route.hostPreflight !== undefined) === true;
		return optedIn ? createLauncherHostCommand(credentialEnv) : undefined;
	} catch {
		return undefined;
	}
}

export function createNativeCodexWorkspace(options: NativeCodexCliOptions): FrozenRouteWorkspacePort {
	const { rootDir, policyPath, stateRoot, expectedPolicyDigest, ledgerWrites, signal } = options;
	if (![rootDir, stateRoot, policyPath].every(value => typeof value === 'string' && path.isAbsolute(value)) ||
		typeof expectedPolicyDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(expectedPolicyDigest) ||
		ledgerWrites !== 'readers-upgraded') {
		throw new SdlcError('INVALID_INPUT', 'Native Codex requires absolute host paths, a qualified policy digest, and upgraded ledger readers');
	}
	signal.throwIfAborted();
	const hostCommand = optionalHostCommand(rootDir, options.codex.credentialEnv);
	const common = {
		stateRoot, policyPath, localPolicyPath: null, machineLocalPolicyPath: null, ledgerWrites,
		codex: { ...options.codex },
	};
	const registration = (authority: Pick<ImplementationGovernorOptions, 'authorizeRun' | 'authorizePriorOperations'>) =>
		createImplementationGovernor({
			...common, ...authority, authorizeTask: deny, authorizeRecovery: deny,
			bridge: { connect: unconnected, revokeAndDrain: unconnected },
		});
	const assessor = registration({ authorizeRun: deny });
	function requirePinnedPolicy(policyDigest: string, transport: string) {
		signal.throwIfAborted();
		if (policyDigest !== expectedPolicyDigest || transport !== 'cli-segment') {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Native Codex policy or transport does not match the qualified route');
		}
	}
	const ledger = new ModelUsageLedger({ stateRoot });
	// Repeats the governor's own admission count, which the route assessment does not report.
	const segmentQuotaUsed = () => {
		const limit = loadPolicy(common).segments?.instanceMaxSegments;
		if (limit === undefined) return false;
		const counted = ledger.readAllEnvelopes().flatMap(envelope => Object.values(envelope.implementation?.segments ?? {}))
			.filter(segment => segment.usage.kind !== 'proven-no-execution').length;
		return counted >= limit;
	};
	const governedQa: PinnedGovernedQaPort = {
		readLedger: runId => ledger.readEnvelope(runId),
		execute(raw, authorize, reviewSignal) {
			const governor = new RepositoryModelGovernor({
				rootDir, execute: executeOperation,
				executeOptions: { ...common, signal: reviewSignal, authorizeImplementationApi: (candidate: NormalizedOperationRequest) => {
					const current = createHash('sha256').update(canonicalJson(loadPolicy(common))).digest('hex');
					requirePinnedPolicy(current, 'cli-segment');
					return authorize(candidate);
				} },
			});
			return governor.execute(raw);
		},
	};
	return {
		probe: { delegatedRoot: options.codex.delegatedRoot },
		governor: {
			assessImplementationRoute(request) {
				const result = assessor.assessImplementationRoute(request);
				requirePinnedPolicy(result.policyDigest, result.transport);
				return result.transport === 'cli-segment' && result.reason !== 'route-not-eligible' && segmentQuotaUsed()
					? { ...result, eligible: false, reason: 'segment-quota' } : result;
			},
			registerImplementationRun(binding, authority) {
				requirePinnedPolicy(binding.policyDigest, binding.transport);
				return registration(authority).registerImplementationRun(binding);
			},
		},
		codexCandidateQualification: {
			...createPinnedLinuxRunners({ pnpmDirectory: options.pnpmDirectory }), signal,
			...(hostCommand ? { hostCommand } : {}),
			...(options.enableGovernedQa === true ? { governedQa } : {}),
			createGovernor: ports => createImplementationGovernor({
				...common, ...ports, authorizeRun: deny,
				authorizeTask(binding, request) {
					requirePinnedPolicy(binding.policyDigest, binding.transport);
					return ports.authorizeTask(binding, request);
				},
			}),
		},
	};
}

export function createNativeCodexCli(options: NativeCodexCliOptions) {
	const frozenRouteWorkspace = createNativeCodexWorkspace(options);
	const { rootDir, stateRoot, policyPath, signal } = options;
	const governor = new RepositoryModelGovernor({
		rootDir, execute: executeOperation, assessReservation,
		executeOptions: { stateRoot, policyPath, localPolicyPath: null, machineLocalPolicyPath: null, signal },
	});
	return (args: readonly string[], streams?: RunCliOptions['streams']) =>
		runCli(args, { rootDir, governor, frozenRouteWorkspace, streams });
}
