const REPORTER_TOKENS = new Set(['--reporter=json', '--json']);

function scriptNameIndex(argv: readonly string[]): number {
	const runAt = argv.indexOf('run');
	if (runAt >= 0 && runAt + 1 < argv.length) return runAt + 1;
	return argv.findIndex((token) => token === 'test' || token.startsWith('test:'));
}

/** Append script args. Insert one `--` only when the script is not invoked via `run`, and keep one trailing reporter. */
export function appendPnpmScriptArgs(
	argv: readonly string[],
	scriptArgs: readonly string[] = [],
	reporter: string | null = null,
): string[] {
	const index = scriptNameIndex(argv);
	if (index < 0) return [...argv, ...scriptArgs, ...(reporter ? [reporter] : [])];
	const head = argv.slice(0, index + 1);
	const carried: string[] = [];
	let carriedReporter: string | null = null;
	for (const token of argv.slice(index + 1)) {
		if (token === '--') continue;
		if (REPORTER_TOKENS.has(token)) {
			carriedReporter = token;
			continue;
		}
		carried.push(token);
	}
	const args = [...carried, ...scriptArgs];
	const chosen = reporter ?? carriedReporter;
	if (scriptArgs.length === 0 && carried.length === 0 && reporter === null) return [...argv];
	if (args.length === 0 && chosen === null) return [...head];
	// `pnpm run <script>` already forwards script args. A `--` there is passed through,
	// and the test runner then ignores `--reporter=json`. Shorthand `pnpm test` needs
	// the separator so pnpm 9 does not keep the reporter, and that release strips it.
	const separator = index > 0 && argv[index - 1] === 'run' ? [] : ['--'];
	return [...head, ...separator, ...args, ...(chosen === null ? [] : [chosen])];
}
