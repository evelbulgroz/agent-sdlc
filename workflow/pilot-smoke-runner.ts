import { SdlcError } from '../policy/errors.ts';
import { assertPilotSmokeDispatchPins, preparePilotSmokeManifest } from '../policy/pilot-smoke-manifest.ts';

type Pins = Parameters<typeof assertPilotSmokeDispatchPins>[2];
type Registration = ReturnType<typeof assertPilotSmokeDispatchPins>['registration'];
type Operation = Registration['smokeOperations'][number];
type Attempt = Operation & { attemptId: string; observedExchanges: number | null };
type Scope = {
	registrationHash: string;
	attempts: readonly Attempt[];
	heldMicrousd: bigint;
	reservedMicrousd: bigint;
	blockedByOverrun: boolean;
};
type Parity = 'match' | 'mismatch' | 'incomplete';

/** Internal composition boundary. The trusted owner supplies measured pins and governed operations. */
export async function runPilotSmokePair<P extends { status: Parity }>({
	manifest, approvedHash, measure, register, inspect, executeApi, executeCodex, compare, now = Date.now,
}: {
	manifest: unknown;
	approvedHash: string;
	measure(): Pins | Promise<Pins>;
	register(registration: Registration): string;
	inspect(scopeId: string): Scope;
	executeApi(binding: { scopeId: string; registrationHash: string; operation: Operation }): Promise<boolean>;
	executeCodex(binding: { scopeId: string; registrationHash: string; operation: Operation }): Promise<boolean>;
	compare(binding: { scopeId: string; registrationHash: string; api: Attempt; codex: Attempt }): P;
	now?: () => number;
}) {
	const input = structuredClone(manifest);
	if (!preparePilotSmokeManifest(input, now(), approvedHash).operatorDigestMatched) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke execution requires a separately supplied digest');
	}
	const recheck = async () => assertPilotSmokeDispatchPins(input, approvedHash, await measure(), now());
	const { registration, registrationHash } = await recheck();
	const { scopeId, smokeOperations: [apiOperation, codexOperation] } = registration;
	if (!apiOperation || !codexOperation || register(registration) !== registrationHash) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke registration does not match its approved digest');
	}
	const binding = { scopeId, registrationHash };
	const read = () => {
		const scope = inspect(scopeId);
		if (scope.registrationHash !== registrationHash) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Smoke ledger registration changed');
		}
		return scope;
	};
	if (read().attempts.length) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Smoke scope already has an attempt; it cannot be resumed');
	}
	const stopped = (arm: 'api' | 'codex') => ({ status: 'blocked', arm, scopeId, scoreable: false } as const);
	const exact = (scope: Scope, expected: Operation, index: number) => {
		const row = scope.attempts[index];
		if (scope.attempts.length !== index + 1 || scope.heldMicrousd !== 0n || scope.reservedMicrousd !== 0n ||
			scope.blockedByOverrun || row?.runId !== expected.runId || row.operationId !== expected.operationId ||
			row.inputHash !== expected.inputHash || row.estimatedMicrousd !== expected.estimatedMicrousd ||
			row.observedExchanges !== 1) return undefined;
		return row;
	};
	if (!await executeApi({ ...binding, operation: apiOperation })) return stopped('api');
	const api = exact(read(), apiOperation, 0);
	if (!api) return stopped('api');
	await recheck();
	if (!await executeCodex({ ...binding, operation: codexOperation })) return stopped('codex');
	const codex = exact(read(), codexOperation, 1);
	if (!codex) return stopped('codex');
	const parity = compare({ ...binding, api, codex });
	return { status: parity.status, scopeId, scoreable: false, parity } as const;
}
