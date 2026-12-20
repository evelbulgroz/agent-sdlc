import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { requirePinnedPilotSource } from './pilot-task-governor-source.ts';

test('requires a clean pinned checkout and exact tracked bytes before using a governor entry', t => {
	const root = fs.mkdtempSync('/tmp/sdlc-task-source-test-');
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const commit = 'a'.repeat(40);
	const blob = 'b'.repeat(40);
	const entry = 'governor/pilot-live-task.ts';
	const bytes = Buffer.from('export const fixture = true;\n');
	const file = path.join(root, entry);
	fs.mkdirSync(path.dirname(file));
	fs.writeFileSync(file, bytes);
	const read = (status = '') => (_git, input) => {
		const args = input[0] === '--no-replace-objects' ? input.slice(2) : input;
		switch (args[0]) {
			case 'rev-parse': return args.includes('--verify') ? `${commit}\n` : '';
			case 'status': return status;
			case 'ls-tree': return `100644 blob ${blob}\t${entry}\0`;
			case 'cat-file': return args[1] === '-s' ? `${bytes.length}\n` : bytes;
			default: return assert.fail(`unexpected Git operation ${args[0]}`);
		}
	};
	assert.equal(requirePinnedPilotSource(root, commit, entry, read()), file);
	assert.throws(() => requirePinnedPilotSource(root, 'c'.repeat(40), entry, read()), /approved commit/);
	assert.throws(() => requirePinnedPilotSource(root, commit, entry, read(' M other.ts\n')), /clean/);
	fs.writeFileSync(file, 'changed despite clean status\n');
	assert.throws(() => requirePinnedPilotSource(root, commit, entry, read()), /approved regular blob/);
});
