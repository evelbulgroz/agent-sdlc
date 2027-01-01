import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanSource, scannedFiles, unexcepted, validateExceptions } from './gate-cause-scanner.mjs';
import { PinnedFileModifiedError, recordPins, verifyPins } from '../host/command-evidence.ts';
import { runIsolatedPrerequisite } from '../execution/isolated-prerequisites.ts';
import { CriticReviewAdapter } from '../review/critic-review.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exceptions = JSON.parse(fs.readFileSync(path.join(root, 'testing/gate-cause-exceptions.json'), 'utf8'));

test('@ac AC-01 @case AC-01.1 a bare catch is flagged', () => {
	assert.equal(scanSource('x.ts', 'try { a(); } catch { return false; }').length, 1);
});

test('@ac AC-01 @case AC-01.2 a catch that rethrows with cause is not flagged', () => {
	assert.equal(scanSource('x.ts', 'try { a(); } catch (e) { throw new Error("x", { cause: e }); }').length, 0);
});

test('@ac AC-01 @case AC-01.3 recordDiagnostic with an empty payload is flagged', () => {
	assert.equal(scanSource('x.ts', 'try { a(); } catch (e) { store.recordDiagnostic({ payload: {} }); }').length, 1);
	assert.equal(scanSource('x.ts', 'try { a(); } catch (e) { store.recordDiagnostic({ payload: { code: "C", cause: String(e) } }); }').length, 0);
});

test('@ac AC-01 @case AC-01.4 a whole-file exception is rejected', () => {
	assert.equal(validateExceptions(root, [{ file: 'host/command-evidence.ts', reason: 'all of it' }], {}).length, 1);
});

test('@ac AC-05 @case AC-05.1 a stale exception excerpt fails', () => {
	assert.equal(validateExceptions(root, [{ file: 'x.ts', excerpt: 'gone', reason: 'r' }], { 'x.ts': 'try {} catch { }' }).length, 1);
});

test('@ac AC-04 @case AC-04.1 the repository passes the scan with honest exceptions', () => {
	const violations = scannedFiles(root).flatMap((file) => scanSource(file, fs.readFileSync(path.join(root, file), 'utf8')));
	assert.deepEqual(unexcepted(violations, exceptions), []);
	assert.deepEqual(validateExceptions(root, exceptions, {}), []);
});

test('@ac AC-02 @case AC-02.1 a pin denial names the path and both pins', () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-cause-'));
	try {
		fs.mkdirSync(path.join(dir, 'pkg'));
		const file = path.join(dir, 'pkg', 'pinned.txt');
		fs.writeFileSync(file, 'one');
		const pins = recordPins(dir, 'pkg', [{ file: 'pinned.txt' }]);
		fs.writeFileSync(file, 'two');
		assert.throws(() => verifyPins(dir, pins), (error) => error instanceof PinnedFileModifiedError && error.message === 'PINNED_FILE_MODIFIED' &&
			error.detail.includes('pinned.txt') && error.detail.includes(pins[0].sha256) && /actual [0-9a-f]{64}/u.test(error.detail));
		fs.rmSync(file);
		assert.throws(() => verifyPins(dir, pins), (error) => error instanceof PinnedFileModifiedError && /unreadable/u.test(error.detail) && error.cause !== undefined);
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('@ac AC-02 @case AC-02.2 a failing store read leaves a diagnostic with the cause and run id', () => {
	const diagnostics = [];
	const adapter = new CriticReviewAdapter({
		rootDir: root,
		runtimeStore: {
			listCriticReviews: () => { throw new Error('store-exploded'); }, saveCriticReview: () => undefined,
			recordDiagnostic: (input) => { diagnostics.push(input); },
		},
	});
	adapter.getRunOperations = () => ({});
	assert.equal(adapter.resolveEffectiveGeneration({ runId: '2027-01-01-x', phase: 'qa', scopeDigest: 'd' }), 0);
	assert.equal(diagnostics.length, 1);
	assert.equal(diagnostics[0].payload.code, 'CRITIC_GENERATION_STORE_READ_FAILED');
	assert.match(diagnostics[0].payload.cause, /store-exploded/u);
	assert.equal(diagnostics[0].payload.runId, '2027-01-01-x');
});

test('@ac AC-02 @case AC-02.3 isolated prerequisite failures carry distinct reasons', () => {
	const step = { id: 's', packagePath: '.', argv: ['node', '-e', '0'], runtimePaths: [], outputPathPrefixes: ['out'], requiredOutputs: [], dependsOn: [] };
	const bad = runIsolatedPrerequisite({ worktreeDir: root, step, timeoutMs: 1.5 });
	assert.equal(bad.reason, 'invalid-timeout');
	assert.match(bad.cause, /1\.5/u);
	const schema = runIsolatedPrerequisite({ worktreeDir: root, step: { ...step, argv: [] } });
	assert.equal(schema.reason, 'invalid-step');
	assert.ok(schema.cause);
});
