import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fencePilotFixtureLease, createPilotFixtureLease } from './pilot-fixture-lease.ts';

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-fixture-lease-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return { root, binding: { leaseFile: path.join(root, 'lease.sqlite'), attemptId: 'fixture' } };
}

test('recovery cannot create a missing lease or fence an empty or missing attempt ID', (t) => {
	const { binding } = fixture(t);
	assert.throws(() => fencePilotFixtureLease(binding), { code: 'ENOENT' });
	for (const attemptId of ['', undefined]) {
		assert.throws(() => createPilotFixtureLease({ ...binding, attemptId }), /Invalid fixture lease binding/);
	}
	assert.equal(fs.existsSync(binding.leaseFile), false);
});

test('a process killed after a workspace write but before its receipt leaves the candidate uncertain', (t) => {
	const { root, binding } = fixture(t);
	const file = path.join(root, 'candidate.txt');
	fs.writeFileSync(file, 'original');
	const moduleUrl = new URL('./pilot-fixture-lease.ts', import.meta.url).href;
	const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
		import fs from 'node:fs';
		import { createPilotFixtureLease } from ${JSON.stringify(moduleUrl)};
		const lease = createPilotFixtureLease(${JSON.stringify(binding)});
		lease.applyEdit(0, () => fs.writeFileSync(${JSON.stringify(file)}, 'first'));
		lease.applyEdit(1, () => {
			fs.writeFileSync(${JSON.stringify(file)}, 'possibly applied');
			process.kill(process.pid, 'SIGKILL');
		});
	`], { env: {}, timeout: 5000 });
	assert.equal(result.signal, 'SIGKILL', result.stderr.toString());
	assert.equal(fs.readFileSync(file, 'utf8'), 'possibly applied');
	const receipt = fencePilotFixtureLease(binding);
	assert.deepEqual(receipt, {
		attemptId: 'fixture', candidateRevision: 1, candidateUncertain: true, evidenceHash: undefined,
	});
	assert.deepEqual(fencePilotFixtureLease(binding), receipt);
	assert.throws(() => createPilotFixtureLease(binding), { code: 'EEXIST' });
});
