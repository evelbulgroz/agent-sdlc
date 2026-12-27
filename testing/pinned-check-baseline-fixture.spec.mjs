import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acceptedVerifiedCount, baseVerification, classifyPinnedFixtureSnapshot } from './pinned-check-baseline-support.mjs';

function snapshot(t, text) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-fixture-'));
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	if (text !== undefined) {
		fs.mkdirSync(path.join(directory, 'src'));
		fs.writeFileSync(path.join(directory, 'src/a.ts'), text);
	}
	return directory;
}

test('@ac AC-01 @case AC-01.1 an absent candidate file is a base call with exit code 0', t => {
	const directory = snapshot(t);
	assert.equal(classifyPinnedFixtureSnapshot(directory, 'src/a.ts'), 'base');
	assert.deepEqual(baseVerification(directory, 'src/a.ts'), { exitCode: 0, output: '' });
});

test('@ac AC-01 @case AC-01.2 the candidate sentence is a candidate and any other text is rejected', t => {
	const candidate = snapshot(t, 'export const graphCandidate = true;\n');
	assert.equal(classifyPinnedFixtureSnapshot(candidate, 'src/a.ts'), 'candidate');
	assert.equal(baseVerification(candidate, 'src/a.ts'), null);
	const other = snapshot(t, 'changed');
	assert.equal(classifyPinnedFixtureSnapshot(other, 'src/a.ts'), 'rejected');
	assert.throws(() => baseVerification(other, 'src/a.ts'));
});

test('@ac AC-01 @case AC-01.3 accepted verification counts are inclusive bounds', () => {
	assert.deepEqual(acceptedVerifiedCount('ordinary'), [1, 2]);
	assert.deepEqual(acceptedVerifiedCount('interrupted'), [0, 1]);
	assert.deepEqual(acceptedVerifiedCount('restart'), [0, 1]);
});
