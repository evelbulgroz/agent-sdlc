import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { SANDBOX_HOSTS, SANDBOX_NSSWITCH, withSandboxEtc } from './pinned-sandbox-etc.ts';

test('@ac AC-02 @case AC-02.1 synthetic files hold fixed content, are read-only and are removed after use', async () => {
	let sources = [];
	await withSandboxEtc(undefined, async args => {
		assert.deepEqual([args[2], args[5]], ['/etc/hosts', '/etc/nsswitch.conf']);
		sources = [args[1], args[4]];
		assert.equal(fs.readFileSync(sources[0], 'utf8'), SANDBOX_HOSTS);
		assert.equal(fs.readFileSync(sources[1], 'utf8'), SANDBOX_NSSWITCH);
		for (const source of sources) assert.equal(fs.statSync(source).mode & 0o777, 0o444);
	});
	for (const source of sources) assert.equal(fs.existsSync(source), false);
});

test('@ac AC-03 @case AC-03.1 the directory is removed when use throws', async () => {
	let source = '';
	await assert.rejects(withSandboxEtc(undefined, async args => { source = args[1]; throw new Error('boom'); }), /boom/);
	assert.equal(fs.existsSync(source), false);
});

test('@ac AC-03 @case AC-03.1 an unwritable temp directory stores sandbox-etc-unavailable and starts nothing', async () => {
	const saved = process.env.TMPDIR;
	process.env.TMPDIR = '/nonexistent-sdlc-tmp';
	let started = false;
	try {
		await assert.rejects(withSandboxEtc(undefined, async () => { started = true; }), error =>
			error.code === 'TASK_EXECUTION_FAILED' && error.metadata.reason === 'PINNED_PREPARATION_FAILED' &&
			error.metadata.preparationReason === 'sandbox-etc-unavailable');
	} finally {
		if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
	}
	assert.equal(started, false);
});
