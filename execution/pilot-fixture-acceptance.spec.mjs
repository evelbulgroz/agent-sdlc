import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { verifyPilotFixtureCompletion } from './pilot-fixture-acceptance.ts';

const evidencePath = 'src/note.test.mjs';
const candidatePath = 'src/note.txt';
const criterion = 'AC-01: Notes show the new text. Given the updated note. Then it is readable.';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pilot-acceptance-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, 'src'));
	fs.writeFileSync(path.join(root, candidatePath), 'updated\n');
	return {
		proposal: { summary: 'Complete' },
		fence: { attemptId: 'fixture', candidateRevision: 1, candidateUncertain: false, evidenceHash: 'a'.repeat(64) },
		attemptId: 'fixture',
		task: {
			worktreeDir: root, runId: 'fixture', taskId: 'note', authoredPaths: [candidatePath],
			authoredTestPaths: [evidencePath], allowedPathPrefixes: ['src'], acceptanceCriteria: [criterion],
			acceptanceEvidenceCommand: [process.execPath, '--test', '--test-reporter=tap', evidencePath],
		},
		execCli: (cmd, argv, options) => execFileSync(cmd, argv, { ...options, env: {} }),
	};
}

test('rejects missing and malformed proposals before running verification', (t) => {
	const base = { ...fixture(t), execCli: () => assert.fail('Invalid proposal reached verification') };
	for (const proposal of [undefined, null, { summary: '' }, { summary: '  ' }, { summary: 'done', run: ['any-command'] }]) {
		assert.deepEqual(verifyPilotFixtureCompletion({ ...base, proposal }), {
			status: 'rejected', reason: 'invalid-completion',
		});
	}
});

test('does not verify a candidate with no usable fence or no obligation plan', (t) => {
	const base = { ...fixture(t), execCli: () => assert.fail('Unbound candidate reached verification') };
	for (const fence of [undefined, { ...base.fence, attemptId: 'another-attempt' },
		{ ...base.fence, candidateUncertain: true }]) {
		assert.deepEqual(verifyPilotFixtureCompletion({ ...base, fence }), {
			status: 'rejected', reason: 'unverified-fence',
		});
	}
	assert.deepEqual(verifyPilotFixtureCompletion({
		...base, task: { ...base.task, acceptanceEvidenceCommand: [] },
	}), { status: 'rejected', reason: 'missing-obligation-plan' });
});

test('requires a passing invocation of the cited test rather than a completion claim', (t) => {
	const base = fixture(t);
	const testSource = (expected) => `
		import assert from 'node:assert/strict';
		import fs from 'node:fs';
		import { test } from 'node:test';
		test('note is visible @ac AC-01', () => {
			assert.equal(fs.readFileSync(new URL('./note.txt', import.meta.url), 'utf8'), ${JSON.stringify(expected)});
		});
	`;
	const testFile = path.join(base.task.worktreeDir, evidencePath);
	fs.writeFileSync(testFile, testSource('incorrect\n'));
	const rejected = verifyPilotFixtureCompletion(base);
	assert.equal(rejected.status, 'rejected');
	assert.equal(rejected.reason, 'verification-failed');
	assert.match(rejected.detail, /not ok/);

	fs.writeFileSync(testFile, testSource('updated\n'));
	const verified = verifyPilotFixtureCompletion(base);
	assert.equal(verified.status, 'verified');
	assert.equal(verified.candidateRevision, 1);
	assert.match(verified.candidateDigest, /^[a-f0-9]{64}$/);

	const changed = verifyPilotFixtureCompletion({
		...base,
		execCli: (...args) => {
			const evidence = base.execCli(...args);
			fs.appendFileSync(path.join(base.task.worktreeDir, candidatePath), 'post-check mutation\n');
			return evidence;
		},
	});
	assert.deepEqual(changed, { status: 'rejected', reason: 'candidate-changed' });
});
