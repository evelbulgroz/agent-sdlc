import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));

function newlineCount(filePath) {
	const data = fs.readFileSync(filePath);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	return { lines, bytes: data.length };
}

test('@ac AC-03 the specifier skill states the packet split, the navigability note, and the test-file exclusion', () => {
	const skill = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
	const sentences = [
		'a non-test implementation path longer than 24576 bytes cannot be reserved whole, and the first slice splits it until that path is at most 24576 bytes before the behavior change',
		'a non-test implementation path longer than 20480 bytes and at most 24576 bytes is recorded with its byte length in Assumptions, and that spec does not split the file',
		'`check-spec` does not measure a test file, and a test file is a path `isTestFilePath` accepts',
	];
	let from = -1;
	for (const sentence of sentences) {
		const index = skill.indexOf(sentence);
		assert.ok(index > from, sentence);
		from = index;
	}
	for (const name of ['SKILL.md', 'SKILL.spec.mjs']) {
		const measured = newlineCount(path.join(dir, name));
		assert.ok(measured.lines <= 500 && measured.bytes <= 20480, `${name} ${measured.lines} lines ${measured.bytes} bytes`);
	}
});
