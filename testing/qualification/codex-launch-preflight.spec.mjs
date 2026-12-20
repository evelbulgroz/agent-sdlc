import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const binary = process.env.AGENT_SDLC_FIXTURE_CODEX_BINARY;

test('pinned native Codex starts in a credential-free, network-disabled, read-only fixture', {
	skip: !binary && 'requires the native Codex binary and local Bubblewrap',
	timeout: 30_000,
}, async (t) => {
	assert.ok(path.isAbsolute(binary));
	assert.equal(fs.lstatSync(binary).isFile(), true, 'pin the native regular file, not a package shim or symlink');
	const hash = createHash('sha256');
	for await (const chunk of fs.createReadStream(binary)) hash.update(chunk);
	assert.match(process.env.AGENT_SDLC_FIXTURE_CODEX_SHA256, /^[a-f0-9]{64}$/);
	assert.equal(hash.digest('hex'), process.env.AGENT_SDLC_FIXTURE_CODEX_SHA256);
	assert.match(process.env.AGENT_SDLC_FIXTURE_CODEX_VERSION, /^\d+\.\d+\.\d+$/);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-codex-launch-preflight-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const fixture = path.join(root, 'fixture');
	fs.mkdirSync(fixture);
	fs.writeFileSync(path.join(fixture, 'marker'), 'readable fixture');
	const privateFile = path.join(root, 'not-mounted');
	fs.writeFileSync(privateFile, 'not part of the checkout');
	const hostNetwork = fs.readlinkSync('/proc/self/ns/net');
	const run = (argv) => execFileSync('/usr/bin/bwrap', [
		'--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
		'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
		'--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/tmp/home',
		'--ro-bind', binary, '/codex', '--ro-bind', fixture, '/work', '--chdir', '/work',
		'--setenv', 'HOME', '/tmp/home', '--setenv', 'CODEX_HOME', '/tmp/home', '--setenv', 'PATH', '/usr/bin',
		'--', ...argv,
	], {
		cwd: root, env: { CODEX_API_KEY: 'synthetic-sentinel', HOME: root }, encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
	}).trim();
	const network = run(['/usr/bin/sh', '-ceu', `
		test -z "\${CODEX_API_KEY+x}"
		test "$HOME" = /tmp/home
		test ! -e "$1"
		test ! -e /sys/fs/cgroup
		test "$(cat marker)" = "readable fixture"
		if (printf unexpected > marker) 2>/dev/null; then exit 1; fi
		if (printf unexpected > new) 2>/dev/null; then exit 1; fi
		readlink /proc/self/ns/net
	`, 'probe', privateFile]);
	assert.match(network, /^net:\[\d+\]$/);
	assert.notEqual(network, hostNetwork);
	assert.equal(fs.readFileSync(path.join(fixture, 'marker'), 'utf8'), 'readable fixture');
	assert.equal(run(['/codex', '--version']), `codex-cli ${process.env.AGENT_SDLC_FIXTURE_CODEX_VERSION}`);
	const help = run(['/codex', 'exec', '--config', 'approval_policy="never"', '--sandbox', 'read-only',
		'--skip-git-repo-check', '--ignore-user-config', '--ephemeral', '--json', '--help']);
	for (const flag of ['--ignore-user-config', '--output-schema', '--output-last-message', '--skip-git-repo-check', '--sandbox']) {
		assert.ok(help.includes(flag), `missing expected pinned CLI flag: ${flag}`);
	}
});
