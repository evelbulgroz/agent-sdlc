import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { resolveCommandPolicy } from '../host/command-policy.ts';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { sha256, type RuntimeState } from '../policy/contracts.ts';
import { ImplementationRouteIdSchema } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';
import { writePinnedCheckSnapshot } from './pinned-check-snapshot.ts';
import { PREPARED_CHECK_TIMEOUT_MS, withPinnedPreparedMounts, type PinnedPreparedMounts } from './pinned-prerequisite-mounts.ts';
import { pinnedToolRevisionSchema, type PinnedToolRevision } from './pinned-candidate-tools.ts';
import { assertPinnedTaskCandidate } from './pinned-task-candidate.ts';
import { readPinnedTaskContext, type PinnedTaskRuntime } from './pinned-task-context.ts';

// Trusted engine port: isolate the command, supervise it on engine loss, and settle only after descendants stop.
export type PinnedCheckRunner = (input: Readonly<{
	argv: readonly string[]; snapshotDirectory: string; maxOutputBytes: number; signal: AbortSignal;
	preparedMounts?: PinnedPreparedMounts;
}>) => Promise<Readonly<{ exitCode: number; output: string }>>;
export const pinnedCheckArguments = z.strictObject({
	checkId: ImplementationRouteIdSchema,
	expectedRevision: pinnedToolRevisionSchema,
});
const resultSchema = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

export async function runPinnedNamedCheck(
	runtime: PinnedTaskRuntime, state: Readonly<RuntimeState>, taskId: string,
	readRevision: () => PinnedToolRevision, runner: PinnedCheckRunner, input: unknown, signal: AbortSignal,
) {
	const parsed = pinnedCheckArguments.safeParse(input);
	if (!parsed.success) throw new SdlcError('INVALID_INPUT', 'Invalid named check arguments');
	const { checkId, expectedRevision } = parsed.data;
	const verify = () => {
		signal.throwIfAborted();
		const basis = readPinnedTaskContext(runtime, state, taskId);
		const check = resolveFrozenRouteChecks(basis.capability, resolveCommandPolicy(basis.profile), basis.approval, [basis.task]).get(checkId);
		const current = readRevision();
		if (!check || current.sequence !== expectedRevision.sequence || current.treeSha !== expectedRevision.treeSha) {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Named check or candidate revision is not current');
		}
		const { approval, task, secretPaths, parentSelectionDigest } = basis;
		return { check, approval, task, secretPaths, parentSelectionDigest };
	};
	const basis = verify();
	const candidateTree = expectedRevision.treeSha;
	assertPinnedTaskCandidate({ rootDir: runtime.rootDir, gitCli: runtime.gitCli, ...basis, candidateTree });
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-named-check-'));
	try {
		const { result, boundedSignal } = await withPinnedPreparedMounts(runtime.rootDir, basis.task.targetPackage, async preparedMounts => {
			const bounded = AbortSignal.any([signal,
				AbortSignal.timeout(preparedMounts ? PREPARED_CHECK_TIMEOUT_MS : 30_000)]);
			writePinnedCheckSnapshot(runtime.rootDir, runtime.gitCli, candidateTree, directory, basis.secretPaths, bounded);
			bounded.throwIfAborted();
			const run = resultSchema.parse(await runner(Object.freeze({
				argv: basis.check.argv, snapshotDirectory: directory, maxOutputBytes: basis.check.maxOutputBytes, signal: bounded,
				...(preparedMounts ? { preparedMounts } : {}),
			})));
			bounded.throwIfAborted();
			return { result: run, boundedSignal: bounded };
		});
		boundedSignal.throwIfAborted();
		if (sha256(verify()) !== sha256(basis)) throw new SdlcError('OPERATION_NOT_PERMITTED', 'Named check scope changed');
		if (Buffer.byteLength(result.output) > basis.check.maxOutputBytes) {
			throw new SdlcError('INPUT_OVERSIZED', 'Named check exceeded its approved output limit');
		}
		assertAuthoritativeInputSafe(result.output, 'Named check output');
		return { method: 'run_check' as const, checkId, revision: expectedRevision, ...result };
	} finally { fs.rmSync(directory, { recursive: true, force: true }); }
}
