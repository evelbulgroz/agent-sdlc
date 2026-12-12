import type { MinimalToolCallRecord } from './minimal-prompt.ts';
import {
	type MinimalVerificationInput,
	type RunVerificationResult,
	type VerificationRuntimeStoreLike,
	runVerification,
	sameArgv,
} from './minimal-verification.ts';
import type { CommandExecFn } from './tool-commands.ts';

export function observeVerificationExec(
	execCli: CommandExecFn,
	record: (argv: readonly string[], exitCode: number) => void,
): CommandExecFn {
	return (command, args = [], options) => {
		const argv = [command, ...args];
		try {
			const value = execCli(command, args, options);
			record(argv, 0);
			return value;
		} catch (error) {
			const status =
				error && typeof error === 'object' && 'status' in error
					? (error as { status?: unknown }).status
					: undefined;
			const exitCode = typeof status === 'number' && Number.isInteger(status) ? status : 1;
			record(argv, exitCode);
			throw error;
		}
	};
}

function commandArgv(call: MinimalToolCallRecord): string[] | null {
	if (call.toolName !== 'run_allowlisted_command') return null;
	const command = call.parameters?.command;
	const args = call.parameters?.args;
	if (typeof command !== 'string' || !Array.isArray(args)) return null;
	if (args.some((part) => typeof part !== 'string')) return null;
	return [command, ...args];
}

function hasPriorSuccess(
	toolCalls: readonly MinimalToolCallRecord[],
	attemptStart: number,
	failedArgv: readonly string[],
): boolean {
	return toolCalls.slice(attemptStart).some((call) => {
		const argv = commandArgv(call);
		const result = call.result;
		return argv !== null && sameArgv(argv, failedArgv) && result?.exitCode === 0 && !result.error;
	});
}

export function confirmVerification({
	execCli,
	runtimeStore,
	clock,
	input,
	attempt,
	toolCalls,
	attemptStart,
}: {
	execCli: CommandExecFn;
	runtimeStore: VerificationRuntimeStoreLike | null | undefined;
	clock: () => number;
	input: MinimalVerificationInput;
	attempt: number;
	toolCalls: readonly MinimalToolCallRecord[];
	attemptStart: number;
}): RunVerificationResult {
	const observed: Array<{ argv: readonly string[]; exitCode: number }> = [];
	const first = runVerification({
		execCli: observeVerificationExec(execCli, (argv, exitCode) => {
			observed.push({ argv, exitCode });
		}),
		runtimeStore,
		clock,
		input,
		attempt,
	});
	if (first.ok || first.terminal || observed.length === 0) return first;
	const failed = [...observed].reverse().find((entry) => entry.exitCode !== 0);
	if (!failed || !hasPriorSuccess(toolCalls, attemptStart, failed.argv)) return first;
	const evidence = input.acceptanceEvidenceCommand;
	return runVerification({
		execCli,
		runtimeStore,
		clock,
		input: {
			...input,
			verificationCommands: [failed.argv],
			acceptanceEvidenceCommand: sameArgv(failed.argv, evidence) ? (evidence ?? null) : null,
		},
		attempt,
	});
}
