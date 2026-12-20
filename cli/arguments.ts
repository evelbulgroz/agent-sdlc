import { SdlcError } from '../policy/errors.ts';

export interface ParsedArguments {
	command: string;
	values: Map<string, string>;
	booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
	'--slug',
	'--goal',
	'--goal-file',
	'--task-plan-file',
	'--obligations-file',
	'--pilot-base-commit',
	'--approved-hash',
	'--governor-root',
	'--codex-binary',
	'--author-vendor',
	'--run',
	'--interrupt',
	'--response',
	'--response-file',
	'--dest',
	'--envelope-file',
	'--branch-name',
	'--learning-insight',
	'--learning-scope',
	'--learning-type',
	'--learning-key',
	'--learning-query',
	'--key',
	'--spec-hash',
	'--role',
	'--fixture',
	'--phase',
	'--turns',
	'--from-run',
	'--prior-run',
	'--prior-task',
	'--step',
	'--executor',
	'--root',
	'--store',
	'--query',
	'--scope',
	'--limit',
	'--file',
	'--package',
	'--profile-id',
	'--result',
	'--owner',
]);

const BOOLEAN_FLAGS = new Set([
	'--json',
	'--pilot-preview',
	'--upsert',
	'--missing-files',
	'--skip-canary',
	'--stdin',
	'--overwrite',
	'--interactive',
	'--create-branch',
	'--create-local-commits',
	'--push',
	'--open-pr',
	'--draft',
	'--apply',
	'--yes',
	'--retry',
	'--dry-run',
	'--orchestrated',
	'--advisory',
	'--warn-only',
]);

const COMMAND_FLAGS = new Map<string, Set<string>>([
	[
		'start',
		new Set([
			'--slug',
			'--goal',
			'--goal-file',
			'--task-plan-file',
			'--obligations-file',
			'--author-vendor',
			'--executor',
			'--skip-canary',
			'--prior-run',
			'--prior-task',
			'--root',
			'--json',
		]),
	],
	[
		'resume',
		new Set([
			'--run',
			'--retry',
			'--response',
			'--response-file',
			'--author-vendor',
			'--learning-insight',
			'--learning-scope',
			'--learning-type',
			'--learning-key',
			'--learning-query',
			'--json',
		]),
	],
	['status', new Set(['--run', '--json'])],
	['approve', new Set(['--run', '--spec-hash', '--json'])],
	['list', new Set(['--json'])],
	['answer', new Set(['--run', '--interrupt', '--response-file', '--stdin', '--json'])],
	[
		'authorize',
		new Set([
			'--run',
			'--envelope-file',
			'--interactive',
			'--create-branch',
			'--create-local-commits',
			'--push',
			'--open-pr',
			'--branch-name',
			'--json',
		]),
	],
	['pr', new Set(['--run', '--push', '--open-pr', '--draft', '--json'])],
	['cancel', new Set(['--run', '--json'])],
	['export', new Set(['--run', '--dest', '--overwrite', '--json'])],
	[
		'post-mortem',
		new Set([
			'--run',
			'--learning-insight',
			'--learning-scope',
			'--learning-type',
			'--learning-key',
			'--learning-query',
			'--json',
		]),
	],
	['prune-runs', new Set(['--dry-run', '--json'])],
	['skills', new Set(['--run', '--apply', '--key', '--yes', '--json'])],
	['help', new Set(['--json'])],
	['check-spec', new Set(['--goal', '--goal-file', '--task-plan-file', '--obligations-file', '--pilot-preview', '--pilot-base-commit', '--json'])],
	['pilot smoke-preflight', new Set(['--file', '--approved-hash', '--governor-root', '--codex-binary', '--root', '--json'])],
	['pilot smoke-prepare', new Set(['--governor-root', '--codex-binary', '--json'])],
	['pilot smoke-run', new Set(['--file', '--approved-hash', '--governor-root', '--codex-binary', '--json'])],
	['reliability replay', new Set(['--json'])],
	['reliability report', new Set(['--run', '--json'])],
	['reliability routes', new Set(['--run', '--json'])],
	['canary check', new Set(['--goal-file', '--task-plan-file', '--obligations-file', '--json'])],
	['canary qualify', new Set(['--run', '--json'])],
	[
		'canary step',
		new Set([
			'--role',
			'--fixture',
			'--phase',
			'--turns',
			'--from-run',
			'--step',
			'--dest',
			'--json',
		]),
	],
	[
		'shell start',
		new Set([
			'--slug',
			'--goal-file',
			'--task-plan-file',
			'--obligations-file',
			'--response-file',
			'--executor',
			'--skip-canary',
			'--prior-run',
			'--prior-task',
			'--json',
		]),
	],
	['shell status', new Set(['--run', '--json'])],
	['shell reply', new Set(['--run', '--response-file', '--json'])],
	['shell watch', new Set(['--run', '--json'])],
	['host check', new Set(['--root', '--json'])],
	['host scaffold', new Set(['--root', '--package', '--profile-id', '--overwrite', '--dry-run', '--json'])],
	['learnings search', new Set(['--root', '--store', '--query', '--scope', '--limit', '--json'])],
	['learnings add', new Set(['--root', '--store', '--file', '--stdin', '--upsert', '--json'])],
	['learnings prune', new Set(['--root', '--store', '--key', '--missing-files', '--apply', '--json'])],
	['learnings validate', new Set(['--root', '--store', '--json'])],
	['learnings graduations', new Set(['--root', '--store', '--advisory', '--warn-only', '--json'])],
	['learnings stats', new Set(['--root', '--store', '--json'])],
	['run init', new Set(['--root', '--slug', '--owner', '--orchestrated', '--json'])],
	['telemetry record', new Set(['--root', '--run', '--result', '--stdin', '--json'])],
	['telemetry export', new Set(['--root', '--slug', '--dest', '--json'])],
]);

/**
 * `--hitl-tty` and `interview` were removed in favor of the `shell`
 * subcommand (docs/specs/retired/agent-sdlc-operator-shell.md). Fail closed
 * rather than silently ignoring the flag/command so stale callers learn the
 * replacement immediately instead of getting an unexpectedly different run.
 */
function rejectRemovedInteractiveSurface(normalizedArgs: readonly string[]): void {
	if (normalizedArgs[0] === 'interview') {
		throw new SdlcError(
			'INVALID_INPUT',
			"The 'interview' command was removed; use 'shell reply' (see the agent-sdlc-shell skill) instead",
		);
	}
	if (normalizedArgs.includes('--hitl-tty')) {
		throw new SdlcError(
			'INVALID_INPUT',
			"'--hitl-tty' was removed; use the 'shell' subcommand (see the agent-sdlc-shell skill) instead",
		);
	}
}

export function parseArguments(args: readonly string[]): ParsedArguments {
	let normalizedArgs = Array.isArray(args) && args[0] === '--' ? args.slice(1) : args;
	if (!Array.isArray(normalizedArgs) || normalizedArgs.length === 0) {
		throw new SdlcError('INVALID_INPUT', usage());
	}
	rejectRemovedInteractiveSurface(normalizedArgs);
	let command = normalizedArgs[0] ?? '';
	if (
		(command === 'reliability' ||
			command === 'canary' ||
			command === 'pilot' ||
			command === 'shell' ||
			command === 'learnings' ||
			command === 'telemetry' ||
			command === 'run' ||
			command === 'host') &&
		typeof normalizedArgs[1] === 'string' &&
		!normalizedArgs[1].startsWith('-')
	) {
		command = `${command} ${normalizedArgs[1]}`;
		normalizedArgs = [command, ...normalizedArgs.slice(2)];
	}
	if (
		command === '--help' ||
		command === '-h' ||
		command === 'help' ||
		normalizedArgs.includes('--help') ||
		normalizedArgs.includes('-h')
	) {
		return { command: 'help', values: new Map(), booleans: new Set() };
	}
	const values = new Map<string, string>();
	const booleans = new Set<string>();
	for (let index = 1; index < normalizedArgs.length; index += 1) {
		const argument = normalizedArgs[index] ?? '';
		if (VALUE_FLAGS.has(argument)) {
			const nextArg = normalizedArgs[index + 1];
			if (
				values.has(argument) ||
				index + 1 >= normalizedArgs.length ||
				typeof nextArg !== 'string' ||
				nextArg.startsWith('--')
			) {
				throw new SdlcError('INVALID_INPUT', `Invalid or duplicate value for ${argument}`);
			}
			values.set(argument, nextArg);
			index += 1;
		} else if (BOOLEAN_FLAGS.has(argument)) {
			if (booleans.has(argument)) {
				throw new SdlcError('INVALID_INPUT', `Duplicate flag ${argument}`);
			}
			booleans.add(argument);
		} else {
			throw new SdlcError('INVALID_INPUT', `Unknown argument '${argument}'`);
		}
	}
	const allowed = COMMAND_FLAGS.get(command);
	if (!allowed) throw new SdlcError('INVALID_INPUT', `Unknown command '${command}'`);
	for (const flag of [...values.keys(), ...booleans]) {
		if (!allowed.has(flag)) {
			throw new SdlcError('INVALID_INPUT', `${flag} is not valid for ${command}`);
		}
	}
	return { command, values, booleans };
}

export function requiredValue(parsed: ParsedArguments, flag: string): string {
	const value = parsed.values.get(flag);
	if (!value) throw new SdlcError('INVALID_INPUT', `${flag} is required`);
	return value;
}

export function usage(): string {
	return [
		'Usage: agent-sdlc <command> [options]',
		'',
		'Commands:',
		'  start        Start a new autonomous SDLC run',
		'               --slug <slug> --goal <text> | --goal-file <path> [--task-plan-file <path>] [--obligations-file <path>] [--executor minimal] [--skip-canary] [--prior-run <run-id> --prior-task <task-id>] [--json]',
		'  check-spec   Validate a spec without creating a run',
		'               --goal <text> | --goal-file <path> [--task-plan-file <path>] [--obligations-file <path>] [--json]',
		'  pilot smoke-preflight',
		'               Inspect smoke pins without dispatch --file <manifest> --governor-root <dir> --codex-binary <path>',
		'               [--root <engine-dir>] [--approved-hash <hash>] [--json]',
		'  pilot smoke-prepare --governor-root <dir> --codex-binary <path> --json',
		'  pilot smoke-run --file <manifest> --approved-hash <hash> --governor-root <dir> --codex-binary <path> [--json]',
		'  reliability replay',
		'               Replay the provider-free sanitized reliability corpus [--json]',
		'  reliability report',
		'               Aggregate read-only reliability evidence [--run <run-id>] [--json]',
		'  reliability routes',
		'               Compare implementer routes within comparable strata [--run <run-id>] [--json]',
		'  canary check Validate a one-task hosted canary before creating a run',
		'               --goal-file <path> --task-plan-file <path> [--obligations-file <path>] [--json]',
		'  canary qualify',
		'               Qualify a completed hosted canary --run <run-id> [--json]',
		'  resume       Resume until the next human gate',
		'               --run <run-id> [--retry] [--response <resp>] [--response-file <path>] [--json]',
		'  approve      Approve the pending specification',
		'               --run <run-id> --spec-hash <hash> [--json]',
		'  status       Show current run status and pending actions',
		'               --run <run-id> [--json]',
		'  list         List all local runs [--json]',
		'  answer       Answer a pending question interrupt non-interactively',
		'               --run <run-id> --response-file <path> | --stdin [--json]',
		'  authorize    Authorize spec implementation with envelope',
		'               --run <run-id> --envelope-file <path> [--create-local-commits] [--push] [--open-pr]',
		'  pr           Prepare draft pull request for a finished run',
		'               --run <run-id> [--push] [--open-pr] [--draft]',
		'  cancel       Cancel a running or pending run [--run <run-id>]',
		'  export       Export run artifacts to a destination directory',
		'               --run <run-id> --dest <path> [--overwrite]',
		'  prune-runs   Clean merged worktrees and archive idle runs [--dry-run] [--json]',
		'  skills       Trace skill learning and prompt attribution',
		'               [--run <run-id>] [--apply --key <key> [--yes]] [--json]',
		'  shell start  Operator shell: validate a goal and start a run once a brief is confirmed',
		'               --goal-file <path> [--slug <slug>] [--task-plan-file <path>] [--obligations-file <path>] [--response-file <path>] [--executor minimal] [--skip-canary] [--prior-run <run-id> --prior-task <task-id>] [--json]',
		'  shell status Operator shell: read-only status and pending continuation card',
		'               --run <run-id> [--json]',
		'  shell reply  Operator shell: submit an operator response for the pending continuation card',
		'               --run <run-id> --response-file <path> [--json]',
		'  shell watch  Operator shell: replay mechanical continuation cards until a human gate is reached',
		'               --run <run-id> [--json]',
		'  run init Create a manual run folder --slug <kebab-slug> [--owner <id>] [--orchestrated]',
		'  telemetry record Record a preflight run for a run folder [--run <slug>] [--stdin|--result <file>]',
		'  telemetry export Export a run\'s telemetry [--slug <slug>] [--dest <file>]',
		'  host scaffold Draft a Tier A host profile and data files [--package <dir>] [--dry-run]',
		'  learnings search|add|prune|validate|stats|graduations',
		'               Project learnings store [--root <dir>] [--store <path>]; search --query <text> [--scope <s>] [--limit <n>];',
		'               add --file <path> | --stdin [--upsert]; prune --key <key> | --missing-files [--apply]; [--json]',
		'  help, -h     Show this help message',
	].join('\n');
}
