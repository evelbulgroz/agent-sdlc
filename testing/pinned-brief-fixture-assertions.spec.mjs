import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('@ac AC-03 the registered fixture asserts byteLength and keeps the bearer-secret failure', () => {
	const source = fs.readFileSync(new URL('./registered-api-fixture.mjs', import.meta.url), 'utf8');
	assert.equal(source.includes('byteLength'), true);
	assert.equal(source.includes('standingRules.completion'), true);
	assert.equal(source.includes('INVALID_CONTRACT'), true);
	assert.equal(source.includes("state: 'absent'"), true);
	assert.equal(/x'\.repeat\(65_536\)/.test(source), false);
	for (const line of source.split('\n')) {
		const found = line.indexOf('files.find');
		if (found !== -1) assert.equal(line.slice(found).includes('.content'), false);
	}
});
