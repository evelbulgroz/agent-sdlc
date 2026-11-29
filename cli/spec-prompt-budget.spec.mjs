import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { completeSpecJson, completeSpecMarkdown, runInventory, throwingGovernor } from '../testing/cli-test-support.ts';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { parseArguments } from './arguments.ts';
import { checkSpecRun } from './commands/maintenance.ts';
import { runCli } from './cli.ts';
import { humanResult } from './human-result.ts';
import { assertSpecPromptFits } from './spec-prompt-start.ts';
import { shellStart } from './shell-driver.ts';
import { startRun } from './commands/start.ts';

const oversized = () => completeSpecJson({ goal: 's'.repeat(30000) });
const parsed = draft => parseArguments(['check-spec', '--goal', JSON.stringify(draft), '--json']);

test('@ac AC-02 @case AC-02.1 check-spec reports packing overflow and exit 2 without creating a run', async () => {
	const before = runInventory();
	const result = checkSpecRun(parsed(oversized()), { rootDir: REPOSITORY_ROOT });
	assert.equal(result.ready, false);
	assert.equal(result.specPromptPacking.fits, false);
	assert.ok(result.specPromptPacking.byteCount > result.specPromptPacking.maxBytes);
	const outcome = await runCli(['check-spec', '--goal', JSON.stringify(oversized()), '--json'],
		{ rootDir: REPOSITORY_ROOT, governor: throwingGovernor() });
	assert.equal(outcome.exitCode, 2);
	assert.deepEqual(runInventory(), before);
});

async function shellRefusal(t, checked) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-prompt-shell-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const goalFile = path.join(rootDir, 'goal.json');
	fs.writeFileSync(goalFile, JSON.stringify(completeSpecJson()));
	const calls = [];
	const result = await shellStart({ rootDir, goalFile,
		runCliFn: async argv => { calls.push(argv); return { exitCode: 2, result: checked }; } });
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], 'check-spec');
	return result;
}

test('@ac AC-02 @case AC-02.2 shell refuses oversized packing without calling start', async t => {
	const packing = { fits: false, byteCount: 30000, lineCount: 20, maxBytes: 24576, maxLines: 1000 };
	const result = await shellRefusal(t, { ready: false, specPromptPacking: packing });
	assert.equal(result.ready, false);
	assert.deepEqual(result.continuation, { action: 'stop', reason: 'SPEC_PROMPT_OVERSIZED' });
	assert.deepEqual(result.specPromptPacking, packing);
});

test('@ac AC-02 @case AC-02.2 oversized shell refusal explains packing counts without pretending a run halted', async t => {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-prompt-cli-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const goalFile = path.join(rootDir, 'goal.json');
	fs.writeFileSync(goalFile, JSON.stringify(oversized()));
	const before = runInventory();
	const cliPath = new URL('./cli.ts', import.meta.url);
	const outcome = spawnSync(process.execPath,
		[cliPath.pathname, 'shell', 'start', '--goal-file', goalFile, '--json'],
		{ cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 30000 });
	assert.equal(outcome.status, 3);
	const result = JSON.parse(outcome.stdout);
	assert.equal(result.continuation.reason, 'SPEC_PROMPT_OVERSIZED');
	assert.equal(result.runId, undefined);
	assert.equal(outcome.stderr.includes('RUN HALTED'), false);
	const packing = result.specPromptPacking;
	const human = humanResult('shell start', result);
	assert.ok(human.includes('SPEC_PROMPT_OVERSIZED'));
	assert.ok(human.includes(`${packing.byteCount}/${packing.maxBytes} bytes`));
	assert.ok(human.includes(`${packing.lineCount}/${packing.maxLines} lines`));
	assert.ok(human.includes('Split the draft'));
	assert.ok(humanResult('shell start', { ...result,
		productObligations: { occupiedCases: [{ remedy: 'Fix occupied case' }] } }).includes('Fix occupied case'));
	assert.deepEqual(runInventory(), before);
});

test('@ac AC-02 @case AC-02.3 start guard rejects overflow before governor or run creation', async () => {
	assert.throws(() => assertSpecPromptFits(oversized(), REPOSITORY_ROOT), error => {
		assert.equal(error.code, 'INPUT_OVERSIZED');
		assert.ok(error.metadata.byteCount > error.metadata.maxBytes);
		assert.equal(error.metadata.maxLines, 1000);
		return true;
	});
	const before = runInventory();
	await assert.rejects(startRun(parseArguments(['start', '--goal', JSON.stringify(oversized())]),
		{ rootDir: REPOSITORY_ROOT, governor: throwingGovernor() }),
	error => error.code === 'INPUT_OVERSIZED');
	assert.deepEqual(runInventory(), before);
});

test('@ac AC-02 @case AC-02.4 shell keeps SPEC_INCOMPLETE for a missing goal', async t => {
	const result = await shellRefusal(t, { ready: false, completeness: { missingFields: ['goal'] } });
	assert.equal(result.continuation.reason, 'SPEC_INCOMPLETE');
	assert.deepEqual(result.missingFields, ['goal']);
	assert.equal(Object.hasOwn(result, 'specPromptPacking'), false);
});

test('@ac AC-02 @case AC-02.5 incomplete draft omits packing report', () => {
	for (const input of [parsed(completeSpecJson({ goal: '' })),
		parseArguments(['check-spec', '--goal', completeSpecMarkdown().replace('Ship the slice', ''), '--json'])]) {
		const result = checkSpecRun(input, { rootDir: REPOSITORY_ROOT });
		assert.equal(result.ready, false);
		assert.ok(result.completeness.missingFields.includes('goal'));
		assert.equal(Object.hasOwn(result, 'specPromptPacking'), false);
	}
});
