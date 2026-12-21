import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { auditPilotCandidateIsolation } from './pilot-candidate-isolation.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-candidate-isolation-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const roots = { api: path.join(root, 'api'), codex: path.join(root, 'codex') };
	for (const dir of Object.values(roots)) {
		fs.mkdirSync(dir, { mode: 0o700 });
		fs.writeFileSync(path.join(dir, 'feature.ts'), 'export const value = 1;\n', { mode: 0o600 });
	}
	return roots;
}

test('attests distinct private workspaces without exposing paths or changing identity on a scoped edit', t => {
	const roots = fixture(t);
	fs.symlinkSync('feature.ts', path.join(roots.api, 'contained'));
	const initial = auditPilotCandidateIsolation(roots);
	assert.match(initial.api, /^[a-f0-9]{64}$/u);
	assert.match(initial.codex, /^[a-f0-9]{64}$/u);
	assert.notEqual(initial.api, initial.codex);
	fs.writeFileSync(path.join(roots.api, 'feature.ts'), 'export const value = 2;\n');
	assert.deepEqual(auditPilotCandidateIsolation(roots), initial);
});

test('rejects shared roots, hardlinks, escaping symlinks, Git metadata and writable-by-peer paths', t => {
	const roots = fixture(t);
	assert.throws(() => auditPilotCandidateIsolation({ ...roots, codex: roots.api }), /not isolated/);
	for (const attack of [
		file => fs.linkSync(path.join(roots.codex, 'feature.ts'), file),
		file => fs.symlinkSync('../codex/feature.ts', file),
		file => { fs.writeFileSync(file, 'unsafe mode'); fs.chmodSync(file, 0o666); },
	]) {
		const file = path.join(roots.api, 'unexpected');
		attack(file);
		assert.throws(() => auditPilotCandidateIsolation(roots), /not isolated/);
		fs.unlinkSync(file);
	}
	fs.mkdirSync(path.join(roots.api, '.git'));
	assert.throws(() => auditPilotCandidateIsolation(roots), /not isolated/);
});
