import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXECUTOR_PAGE_EDGE_LINES } from './tool-read.ts';
import { presentVerificationPage } from './verification-page.ts';
import { failedCommand, loopInput, openLoop, sizedLog } from '../testing/minimal-executor-fixtures.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function newlineCount(filePath) {
	const data = fs.readFileSync(filePath);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	return { lines, bytes: data.length };
}

function wideLines(count, markLine, mark) {
	const lines = [];
	for (let index = 1; index <= count; index += 1) {
		const body = index === markLine ? mark : `L${String(index).padStart(4, '0')}`;
		lines.push(body.padEnd(180, 'x'));
	}
	return lines.join('\n');
}

function commandError(stdout, stderr, status = 1) {
	return Object.assign(new Error('verification failed'), { status, stdout, stderr });
}

function pagePath(prompt) {
	const match = prompt.match(/\.tmp\/executor-pages\/\S+/);
	assert.ok(match);
	return match[0];
}

function longSentence(page, exitCode, lineCount) {
	const omittedEnd = lineCount - 120;
	const tailStart = lineCount - 119;
	const readFrom = Math.max(41, tailStart - 80);
	const readTo = tailStart - 1;
	return `The worktree already contains this attempt's writes. Command exited ${exitCode}. Full output: ${page} (${lineCount} lines). Lines 41-${omittedEnd} are omitted. Read ${page} from line ${readFrom} through line ${readTo} before changing a file.`;
}

test('@ac AC-01 @case AC-01.1 a long stdout tail stays in the prompt and names the omitted page range', async () => {
	const stdout = wideLines(200, 100, 'TAIL-SENTINEL');
	const loop = openLoop({
		label: 'page-tail',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw failedCommand(stdout);
				return '';
			};
		})(),
	});
	try {
		const first = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(first.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		const rel = pagePath(prompt);
		const page = fs.readFileSync(path.join(loop.worktreeDir, rel), 'utf8');
		const lineCount = page.split('\n').length;
		assert.equal(page, stdout);
		assert.ok(prompt.startsWith(`${loop.governor.calls[0].prompt}\n`));
		assert.equal(prompt.includes('TAIL-SENTINEL'), true);
		assert.deepEqual(prompt.split('\n').slice(-40), stdout.split('\n').slice(-40));
		assert.equal(prompt.includes(longSentence(rel, 1, lineCount)), true);
		assert.equal(stdout.split('\n').slice(0, 40).join('\n').includes('TAIL-SENTINEL'), false);
		assert.equal(stdout.split('\n').slice(-40).join('\n').includes('TAIL-SENTINEL'), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-01 @case AC-01.2 a stdout sentinel survives a longer stderr window', async () => {
	const stdout = wideLines(200, 150, 'STDOUT-SENTINEL');
	const stderr = wideLines(200, 0, 'STDERR-ONLY');
	const loop = openLoop({
		label: 'page-stderr',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw commandError(stdout, stderr);
				return '';
			};
		})(),
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(result.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		assert.equal(stdout.split('\n').slice(-120).join('\n').includes('STDOUT-SENTINEL'), true);
		assert.equal(stderr.includes('STDOUT-SENTINEL'), false);
		assert.equal(prompt.includes('STDOUT-SENTINEL'), true);
		assert.equal(fs.readFileSync(path.join(loop.worktreeDir, pagePath(prompt)), 'utf8'), `${stdout}${stderr}`);
	} finally {
		await loop.close();
	}
});

test('@ac AC-02 a 12000 byte verification log stays inlined without a repair sentence', async () => {
	const log = sizedLog(12_000);
	const loop = openLoop({
		label: 'page-inline',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw failedCommand(log);
				return '';
			};
		})(),
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir));
		assert.equal(result.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		assert.equal(prompt.includes(log), true);
		assert.equal(prompt.includes('.tmp/executor-pages'), false);
		assert.equal(prompt.includes('The worktree already contains this attempt\'s writes.'), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-03 a paged verification still accepts a write that never reads the page', async () => {
	const stdout = wideLines(200, 100, 'TAIL-SENTINEL');
	let checks = 0;
	const loop = openLoop({
		label: 'page-unread',
		script: [
			{ action: { kind: 'complete', summary: 'failed' } },
			{
				action: {
					kind: 'tool_call',
					toolName: 'write_file',
					parameters: { path: 'src/note.txt', content: 'note', acknowledgedShrink: false },
				},
			},
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: () => {
			checks += 1;
			if (checks === 1) throw failedCommand(stdout);
			return '';
		},
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(result.status, 'completed');
		assert.equal(fs.readFileSync(path.join(loop.worktreeDir, 'src/note.txt'), 'utf8'), 'note');
		assert.equal(loop.governor.calls[1].prompt.includes('The worktree already contains this attempt\'s writes.'), true);
		assert.equal(loop.governor.calls[1].prompt.includes('read_file'), false);
	} finally {
		await loop.close();
	}
});

test('@ac AC-04 the verification pager and its caller stay inside the navigability budget', () => {
	for (const name of ['execution/verification-page.ts', 'execution/verification-page.spec.mjs', 'execution/minimal-verification.ts']) {
		const measured = newlineCount(path.join(ROOT, name));
		assert.ok(measured.lines <= 500 && measured.bytes <= 20480, `${name} ${measured.lines} lines ${measured.bytes} bytes`);
	}
	assert.equal(EXECUTOR_PAGE_EDGE_LINES, 40);
});

test('@ac AC-05 @case AC-05.1 stdout without a trailing newline stays glued to stderr', async () => {
	const stdout = `${wideLines(200, 1, 'L0001')}JOIN`;
	const stderr = 'ERR\n';
	const loop = openLoop({
		label: 'page-glue',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw commandError(stdout, stderr);
				return '';
			};
		})(),
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(result.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		const rel = pagePath(prompt);
		const page = fs.readFileSync(path.join(loop.worktreeDir, rel), 'utf8');
		const lineCount = page.split('\n').length;
		assert.equal(page, `${stdout}${stderr}`);
		assert.equal(page.endsWith('JOINERR\n'), true);
		assert.equal(lineCount, stdout.split('\n').length + stderr.split('\n').length - 1);
		assert.equal(prompt.includes(longSentence(rel, 1, lineCount)), true);
	} finally {
		await loop.close();
	}
});

test('@ac AC-05 @case AC-05.2 trailing newlines count as an empty last page line', async () => {
	const stdout = `${'x'.repeat(32_000)}\n`;
	const stderr = 'ERR\n';
	const loop = openLoop({
		label: 'page-trailing',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw commandError(stdout, stderr);
				return '';
			};
		})(),
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir, { maxSourceEditIterations: 2 }));
		assert.equal(result.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		const page = fs.readFileSync(path.join(loop.worktreeDir, pagePath(prompt)), 'utf8');
		const lines = page.split('\n');
		assert.equal(page, `${stdout}${stderr}`);
		assert.equal(lines.at(-1), '');
		assert.equal(lines.length, stdout.split('\n').length + stderr.split('\n').length - 1);
		assert.equal(prompt.includes(`(${lines.length} lines)`), true);
	} finally {
		await loop.close();
	}
});

test('@ac AC-05 @case AC-05.3 an inlined log glues stdout to stderr and skips the repair sentence', async () => {
	const loop = openLoop({
		label: 'page-inline-glue',
		script: [
			{ action: { kind: 'complete', summary: 'done' } },
			{ action: { kind: 'complete', summary: 'done' } },
		],
		execCli: (() => {
			let checks = 0;
			return () => {
				checks += 1;
				if (checks === 1) throw commandError('HEAD', 'TAIL');
				return '';
			};
		})(),
	});
	try {
		const result = await loop.executor.execute(loopInput(loop.worktreeDir));
		assert.equal(result.status, 'completed');
		const prompt = loop.governor.calls[1].prompt;
		assert.equal(prompt.includes('HEADTAIL'), true);
		assert.equal(prompt.includes('.tmp/executor-pages'), false);
		assert.equal(prompt.includes('The worktree already contains this attempt\'s writes.'), false);
	} finally {
		await loop.close();
	}
});

test('empty verification streams stay inlined and a 160-line page has no omission seam', () => {
	const empty = presentVerificationPage({
		stdout: '',
		stderr: '',
		exitCode: 1,
		worktreeDir: '/tmp',
		name: 'empty',
	});
	assert.equal(empty.text, '');
	assert.equal(empty.pagedPath, null);
	const lines = Array.from({ length: 160 }, (_, index) => `S${String(index).padStart(3, '0')}`.padEnd(220, 'y'));
	const worktreeDir = fs.mkdtempSync(path.join('/tmp', 'verification-page-'));
	try {
		const stderrOnly = presentVerificationPage({
			stdout: '',
			stderr: `${'z'.repeat(32_001)}\n`,
			exitCode: 2,
			worktreeDir,
			name: 'stderr-only',
		});
		assert.equal(stderrOnly.text.includes('\nstderr\n'), true);
		assert.equal(stderrOnly.text.includes('\nstdout\n'), false);
		const paged = presentVerificationPage({
			stdout: lines.join('\n'),
			stderr: '',
			exitCode: 1,
			worktreeDir,
			name: 'short',
		});
		assert.equal(paged.text.includes('Lines 41-'), false);
		assert.equal(paged.pagedPath !== null, true);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});

test('a verification page write failure throws page-write-failed', () => {
	const worktreeDir = fs.mkdtempSync(path.join('/tmp', 'verification-page-'));
	try {
		fs.writeFileSync(path.join(worktreeDir, '.tmp'), 'not-a-directory');
		assert.throws(
			() => presentVerificationPage({
				stdout: 'x'.repeat(32_001),
				stderr: '',
				exitCode: 1,
				worktreeDir,
				name: 'blocked',
			}),
			(error) => String(error.message).startsWith('page-write-failed'),
		);
	} finally {
		fs.rmSync(worktreeDir, { recursive: true, force: true });
	}
});
