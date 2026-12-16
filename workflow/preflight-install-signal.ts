// A finished test script stays a test failure when pnpm also prints its missing-install warning.

const FINISHED_TEST_SCRIPT = 'Test failed. See above for more details.';
const MISSING_INSTALL = 'node_modules missing';

export function isMissingInstallSignal(sanitizedOutput: string): boolean {
	return sanitizedOutput.includes(MISSING_INSTALL) && !sanitizedOutput.includes(FINISHED_TEST_SCRIPT);
}
