import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validatePrerequisiteOutputs } from './prerequisite-output-validation.ts';

function fixture(fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prerequisite-output-'));
	try {
		fs.mkdirSync(path.join(root, 'generated/sub'), { recursive: true });
		fs.writeFileSync(path.join(root, 'generated/sub/config.json'), '{}');
		fn(root);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test('@ac AC-01 @case AC-01.2 accepts contained files and relative internal symlinks', () => {
	fixture((root) => {
		fs.symlinkSync('sub/config.json', path.join(root, 'generated/config.json'));
		assert.deepEqual(validatePrerequisiteOutputs(root, ['generated'], ['generated/config.json']), []);
	});
});

test('@ac AC-02 @case AC-02.2 rejects absolute, escaping and dangling symlinks', () => {
	for (const target of ['/etc/passwd', '../../outside', 'missing']) {
		fixture((root) => {
			fs.symlinkSync(target, path.join(root, 'generated/escape'));
			assert.throws(() => validatePrerequisiteOutputs(root, ['generated'], ['generated/sub/config.json']), /unsafe output/i);
		});
	}
});

test('@ac AC-02 @case AC-02.2 rejects hardlinked outputs and symlinked output roots', () => {
	fixture((root) => {
		fs.linkSync(path.join(root, 'generated/sub/config.json'), path.join(root, 'generated/copy'));
		assert.throws(() => validatePrerequisiteOutputs(root, ['generated'], ['generated/sub/config.json']), /unsafe output/i);
	});
	fixture((root) => {
		fs.symlinkSync('generated', path.join(root, 'alias'));
		assert.throws(() => validatePrerequisiteOutputs(root, ['alias'], ['alias/sub/config.json']), /unsafe output/i);
	});
});

test('@ac AC-03 @case AC-03.2 reports absent required outputs and rejects unsafe declarations', () => {
	fixture((root) => {
		assert.deepEqual(validatePrerequisiteOutputs(root, ['generated'], ['generated/missing']), ['generated/missing']);
		for (const [prefixes, required] of [
			[['../outside'], ['../outside/x']],
			[['generated'], ['elsewhere']],
			[['generated', 'generated/sub'], ['generated/sub/config.json']],
		]) assert.throws(() => validatePrerequisiteOutputs(root, prefixes, required), /invalid output/i);
	});
});
