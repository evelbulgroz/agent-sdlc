import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MINIMAL_MAX_ATTEMPTS, MINIMAL_TOOL_CALL_CAP } from './minimal-executor.ts';
import { observeVerificationExec } from './verification-retry.ts';
import { writeSyntheticHostProfile } from '../testing/cli-test-support.ts';
import { loopInput, openLoop, readTranscripts } from '../testing/minimal-executor-fixtures.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UNIT = ['run', 'test:unit'];

function complete(summary) {
	return { action: { kind: 'complete', summary } };
}

function command(args) {
	return {
		action: {
			kind: 'tool_call',
			toolName: 'run_allowlisted_command',
			parameters: { command: 'pnpm', args },
		},
	};
}

function fail(stdout, status = 1) {
	return Object.assign(new Error('verification failed'), { status, stdout, stderr: '' });
}

function argvOf(commandName, args) {
	return [commandName, ...(args ?? [])].join(' ');
}

function runScript({ label, script, input, execCli, completionValidator }) {
	const calls = [];
	const loop = openLoop({
		label,
		script,
		completionValidator,
		execCli: (commandName, args) => {
			calls.push(argvOf(commandName, args));
			return execCli(calls.at(-1), calls.length);
		},
	});
	return { loop, calls, input: input ?? loopInput(loop.worktreeDir) };
}

function newlineCount(filePath) {
	const data = fs.readFileSync(filePath);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	return { lines, bytes: data.length };
}

function feedbackText(loop) {
	return readTranscripts(loop.fixture.artifacts.artifactsDir)
		.flatMap((entry) => entry.toolCalls ?? [])
		.map((call) => String(call.result?.stdout ?? ''))
		.join('\n');
}

test('@ac AC-01 @case AC-01.1 a confirming exit 0 completes without another model call', async () => {
	const { loop, calls, input } = runScript({
		label: 'retry-pass',
		script: [command(UNIT), complete('done')],
		execCli: (argv, index) => {
			if (index === 2) throw fail('POST-HOC');
			assert.equal(argv, 'pnpm run test:unit');
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(input);
		assert.equal(result.status, 'completed');
		assert.equal(result.attempts, 1);
		assert.equal(loop.governor.calls.length, 2);
		assert.equal(calls.length, 3);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.2 a confirming exit 0 still reports evidence-failed', async () => {
	const { loop, calls, input } = runScript({
		label: 'retry-evidence',
		script: [command(UNIT), complete('done')],
		input: undefined,
		completionValidator: () => ({ pass: false, summary: 'EVIDENCE-SENTINEL' }),
		execCli: (_argv, index) => {
			if (index === 2) throw fail('POST-HOC');
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 1 }));
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'evidence-failed');
		assert.equal(result.attempts, 1);
		assert.equal(loop.governor.calls.length, 2);
		assert.equal(calls.length, 3);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.3 a confirming pass does not rerun earlier commands or acceptance evidence', async () => {
	const { loop, calls } = runScript({
		label: 'retry-sequence-pass',
		script: [command(UNIT), complete('done')],
		execCli: (argv, index) => {
			if (argv === 'pnpm run typecheck') return '';
			if (index === 3) throw fail('POST-HOC');
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			verificationCommands: [['pnpm', 'run', 'typecheck'], ['pnpm', 'run', 'test:unit']],
			acceptanceEvidenceCommand: ['pnpm', 'run', 'test:e2e'],
		}));
		assert.equal(result.status, 'completed');
		assert.equal(calls.length, 4);
		assert.equal(calls.filter((argv) => argv === 'pnpm run typecheck').length, 1);
		assert.equal(calls.filter((argv) => argv === 'pnpm run test:e2e').length, 0);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.1 a confirming non-zero exit consumes the attempt', async () => {
	const { loop, calls } = runScript({
		label: 'retry-fail',
		script: [command(UNIT), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			throw fail(index === 2 ? 'POST-HOC' : 'CONFIRM');
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 1 }));
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
		assert.equal(result.attempts, 1);
		assert.equal(calls.length, 3);
		assert.equal(feedbackText(loop).includes('CONFIRM'), true);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.2 an earlier exit 0 does not authorize the next attempt', async () => {
	const { loop, calls } = runScript({
		label: 'retry-next-attempt',
		script: [command(UNIT), complete('attempt 1'), complete('attempt 2')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			if (index > 4) throw fail('ATTEMPT2-RERUN');
			throw fail(index === 3 ? 'CONFIRM' : 'POST-HOC');
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(calls.length, 4);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
		assert.equal(loop.governor.calls.every((call) => !String(call.prompt).includes('ATTEMPT2-RERUN')), true);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 @case AC-02.3 a confirming failure does not rerun passing commands or acceptance evidence', async () => {
	const { loop, calls } = runScript({
		label: 'retry-sequence-fail',
		script: [command(UNIT), complete('done')],
		execCli: (argv, index) => {
			if (argv === 'pnpm run typecheck') return 'TYPECHECK-OK';
			if (index === 1) return '';
			throw fail(index === 3 ? 'POST-HOC' : 'CONFIRM');
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			maxSourceEditIterations: 1,
			verificationCommands: [['pnpm', 'run', 'typecheck'], ['pnpm', 'run', 'test:unit']],
			acceptanceEvidenceCommand: ['pnpm', 'run', 'test:e2e'],
		}));
		const feedback = feedbackText(loop);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
		assert.equal(calls.length, 4);
		assert.equal(calls.filter((argv) => argv === 'pnpm run typecheck').length, 1);
		assert.equal(calls.filter((argv) => argv === 'pnpm run test:e2e').length, 0);
		assert.equal(feedback.includes('CONFIRM'), true);
		assert.equal(feedback.includes('TYPECHECK-OK'), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-03 @case AC-03.1 a verification with no prior exit 0 runs once per attempt', async () => {
	let execs = 0;
	const loop = openLoop({
		label: 'retry-none',
		script: [complete('one'), complete('two'), complete('three')],
		execCli: () => {
			execs += 1;
			throw fail('POST-HOC');
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir));
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
		assert.equal(result.attempts, 3);
		assert.equal(loop.governor.calls.length, 3);
		assert.equal(execs, 3);
	} finally {
		await loop.close();
	}
});

test('@ac AC-03 @case AC-03.2 a different argv exit 0 does not authorize a rerun', async () => {
	const { loop, calls } = runScript({
		label: 'retry-other-argv',
		script: [command(['run', 'test:unit', '--', 'src/other.spec.mjs']), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			throw fail('POST-HOC');
		},
	});
	try {
		writeSyntheticHostProfile(loop.worktreeDir, {
			commandPolicy: { repositoryScripts: [['pnpm', 'run', 'test:unit', '--', 'src/other.spec.mjs']] },
		});
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 1 }));
		assert.equal(calls.length, 2);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
	} finally {
		await loop.close();
	}
});

test('@ac AC-04 the retry collaborator and the executor stay inside the navigability budget', () => {
	for (const name of ['execution/verification-retry.ts', 'execution/verification-retry.spec.mjs', 'execution/minimal-executor.ts']) {
		const measured = newlineCount(path.join(ROOT, name));
		assert.ok(measured.lines <= 500 && measured.bytes <= 20480, `${name} ${measured.lines} lines ${measured.bytes} bytes`);
	}
	assert.equal(MINIMAL_MAX_ATTEMPTS, 3);
	assert.equal(MINIMAL_TOOL_CALL_CAP, 150);
});

test('@ac AC-05 @case AC-05.1 an integer status is recorded and the same error is rethrown', async () => {
	const thrown = Object.assign(new Error('four'), { status: 4 });
	const seen = [];
	const wrapped = observeVerificationExec(() => {
		throw thrown;
	}, (argv, exitCode) => seen.push({ argv, exitCode }));
	assert.throws(() => wrapped('pnpm', UNIT), (error) => error === thrown);
	assert.deepEqual(seen, [{ argv: ['pnpm', ...UNIT], exitCode: 4 }]);
	const { loop, calls } = runScript({
		label: 'retry-status',
		script: [command(UNIT), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			throw fail('FOUR', 4);
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 1 }));
		assert.equal(calls.length, 3);
		assert.equal(result.status, 'failed');
		assert.equal(result.failureReason, 'verification-failed');
	} finally {
		await loop.close();
	}
});

test('@ac AC-05 @case AC-05.2 a missing or non-integer status is recorded as 1', async () => {
	const missing = Object.assign(new Error('missing'), { stdout: 'NO-STATUS' });
	const fractional = Object.assign(new Error('fraction'), { status: 1.5 });
	const seen = [];
	const wrapped = observeVerificationExec((commandName, args) => {
		throw args[0] === 'missing' ? missing : fractional;
	}, (_argv, exitCode) => seen.push(exitCode));
	assert.throws(() => wrapped('pnpm', ['missing']), (error) => error === missing);
	assert.throws(() => wrapped('pnpm', ['fraction']), (error) => error === fractional);
	assert.deepEqual(seen, [1, 1]);
	const { loop, calls } = runScript({
		label: 'retry-no-status',
		script: [command(UNIT), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			if (index === 2) throw missing;
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir));
		assert.equal(calls.length, 3);
		assert.equal(result.status, 'completed');
	} finally {
		await loop.close();
	}
});

test('@ac AC-05 @case AC-05.3 a status 0 throw is recorded as 0 and does not confirm', async () => {
	const thrown = Object.assign(new Error('zero'), { status: 0, stdout: 'ZERO-OUT', stderr: 'ZERO-ERR' });
	const seen = [];
	const wrapped = observeVerificationExec(() => {
		throw thrown;
	}, (_argv, exitCode) => seen.push(exitCode));
	assert.throws(() => wrapped('pnpm', UNIT), (error) => error === thrown);
	const returned = observeVerificationExec(() => 'ok', (_argv, exitCode) => seen.push(exitCode));
	assert.equal(returned('pnpm', UNIT), 'ok');
	assert.deepEqual(seen, [0, 0]);
	const { loop, calls } = runScript({
		label: 'retry-status-zero',
		script: [command(UNIT), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			throw thrown;
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir));
		assert.equal(calls.length, 2);
		assert.equal(result.status, 'completed');
		assert.equal(feedbackText(loop).includes('ATTEMPT2-RERUN'), false);
	} finally {
		await loop.close();
	}
});

test('an acceptance evidence failure is confirmed without rerunning the earlier command', async () => {
	const { loop, calls } = runScript({
		label: 'retry-evidence-argv',
		script: [command(UNIT), complete('done')],
		execCli: (argv, index) => {
			if (argv === 'pnpm run typecheck') return '';
			if (index === 3) throw fail('POST-HOC');
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, {
			verificationCommands: [['pnpm', 'run', 'typecheck']],
			acceptanceEvidenceCommand: ['pnpm', 'run', 'test:unit'],
		}));
		assert.equal(result.status, 'completed');
		assert.equal(calls.filter((argv) => argv === 'pnpm run typecheck').length, 1);
		assert.equal(calls.filter((argv) => argv === 'pnpm run test:unit').length, 3);
	} finally {
		await loop.close();
	}
});

test('a preparation failure and a page-write failure do not confirm', async () => {
	const prepared = runScript({
		label: 'retry-prepare',
		script: [command(UNIT), complete('done')],
		execCli: () => '',
	});
	try {
		const result = await prepared.loop.executor.execute(loopInput(prepared.loop.worktreeDir, {
			maxSourceEditIterations: 1,
			prepareVerification: () => ({ ok: false, reason: 'missing', output: '' }),
		}));
		assert.equal(prepared.calls.length, 1);
		assert.equal(result.failureReason, 'preparation-missing');
	} finally {
		await prepared.loop.close();
	}
	const paged = runScript({
		label: 'retry-page',
		script: [command(UNIT), complete('done')],
		execCli: (_argv, index) => {
			if (index === 1) return '';
			throw fail('x'.repeat(32_001));
		},
	});
	try {
		fs.writeFileSync(path.join(paged.loop.worktreeDir, '.tmp'), 'not-a-directory');
		const result = await paged.loop.executor.execute(loopInput(paged.loop.worktreeDir, { maxSourceEditIterations: 1 }));
		assert.equal(paged.calls.length, 2);
		assert.equal(result.failureReason, 'page-write-failed');
	} finally {
		await paged.loop.close();
	}
});
