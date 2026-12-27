import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { hashEvidenceBytes } from '../host/evidence-files.ts';
import { assertPinnedSnapshotFiles } from '../workflow/pinned-check-snapshot.ts';
import { createPinnedLinuxRunners } from '../workflow/pinned-linux-runners.ts';

const probe = spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true'], { stdio: 'ignore' });
const skip = probe.status === 0 ? false : 'bwrap or user namespaces are unavailable';

const script = `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const out = [];
out.push(fs.readFileSync('/source/node_modules/dep.txt', 'utf8'));
for (const target of ['/source/node_modules/new.txt', '/source/src.txt']) {
	try { fs.writeFileSync(target, 'x'); out.push('wrote ' + target); } catch { out.push('denied ' + target); }
}
fs.writeFileSync('/source/node_modules/.vite/cache', 'x');
out.push(spawnSync('bash', ['-c', 'env true && echo shell'], { encoding: 'utf8' }).stdout.trim());
console.log(out.join('|'));
`;

test('@ac AC-01 @case AC-01.3 prepared mounts expose dependencies and tools, deny writes outside declared tmpfs', { skip }, async () => {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prereq-fixture-'));
	try {
		const snapshotDirectory = path.join(temp, 'snapshot');
		const viewDirectory = path.join(temp, 'view');
		fs.mkdirSync(snapshotDirectory);
		fs.mkdirSync(path.join(viewDirectory, 'node_modules/.vite'), { recursive: true });
		fs.writeFileSync(path.join(snapshotDirectory, 'probe.mjs'), script);
		fs.writeFileSync(path.join(snapshotDirectory, 'src.txt'), 'source');
		fs.writeFileSync(path.join(viewDirectory, 'node_modules/dep.txt'), 'dep');
		const { checkRunner } = createPinnedLinuxRunners();
		const result = await checkRunner({
			argv: ['node', 'probe.mjs'], snapshotDirectory, maxOutputBytes: 64 * 1024, signal: AbortSignal.timeout(20_000),
			preparedMounts: { viewDirectory, dependencyPaths: ['node_modules'], runtimePaths: ['/usr/bin', ...(fs.existsSync('/usr/lib/cargo') ? ['/usr/lib/cargo'] : [])], writablePaths: ['node_modules/.vite'] },
		});
		assert.equal(result.exitCode, 0, result.output);
		assert.match(result.output, /^dep\|denied \/source\/node_modules\/new.txt\|denied \/source\/src.txt\|shell/m);
		assert.equal(fs.existsSync(path.join(viewDirectory, 'node_modules/.vite/cache')), false);
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}
});

const lookupScript = `
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
const out = [(await dns.lookup('localhost', { family: 4 })).address];
await new Promise((resolve, reject) => {
	const server = net.createServer(socket => socket.end('ok')).listen(0, 'localhost', () => {
		net.connect(server.address().port, 'localhost').on('data', () => { out.push('connected'); server.close(resolve); }).on('error', reject);
	});
});
await dns.lookup('example.com').then(() => out.push('resolved'), () => out.push('unresolved'));
try { fs.writeFileSync('/etc/hosts', 'x'); out.push('wrote'); } catch { out.push('denied'); }
console.log(out.join('|'));
`;

test('@ac AC-01 @case AC-01.2 localhost resolves without prepared mounts, other names and /etc writes fail', { skip }, async () => {
	const snapshotDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-etc-fixture-'));
	try {
		fs.writeFileSync(path.join(snapshotDirectory, 'probe.mjs'), lookupScript);
		const { checkRunner } = createPinnedLinuxRunners();
		const result = await checkRunner({
			argv: ['node', 'probe.mjs'], snapshotDirectory, maxOutputBytes: 64 * 1024, signal: AbortSignal.timeout(20_000),
		});
		assert.equal(result.exitCode, 0, result.output);
		assert.match(result.output, /^127\.0\.0\.1\|connected\|unresolved\|denied/m);
	} finally {
		fs.rmSync(snapshotDirectory, { recursive: true, force: true });
	}
});

function withMountedTree(fn) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-prereq-fixture-'));
	const snapshotDirectory = path.join(temp, 'snapshot');
	const viewDirectory = path.join(temp, 'view');
	fs.mkdirSync(snapshotDirectory);
	fs.mkdirSync(path.join(viewDirectory, 'node_modules/.vite'), { recursive: true });
	fs.writeFileSync(path.join(viewDirectory, 'node_modules/dep.txt'), 'dep');
	const preparedMounts = { viewDirectory, dependencyPaths: ['node_modules'], runtimePaths: ['/usr/bin', ...(fs.existsSync('/usr/lib/cargo') ? ['/usr/lib/cargo'] : [])], writablePaths: ['node_modules/.vite'] };
	return fn({ snapshotDirectory, preparedMounts }).finally(() => fs.rmSync(temp, { recursive: true, force: true }));
}

test('@ac AC-03 @case AC-03.1 a writablePaths write is absent from the next execution', { skip }, () => withMountedTree(async ({ snapshotDirectory, preparedMounts }) => {
	const { checkRunner } = createPinnedLinuxRunners();
	const run = argv => checkRunner({ argv, snapshotDirectory, maxOutputBytes: 64 * 1024, signal: AbortSignal.timeout(20_000), preparedMounts });
	const wrote = await run(['node', '-e', "require('fs').writeFileSync('/source/node_modules/.vite/cache', 'x')"]);
	assert.equal(wrote.exitCode, 0, wrote.output);
	const next = await run(['node', '-e', "process.exit(require('fs').existsSync('/source/node_modules/.vite/cache') ? 1 : 0)"]);
	assert.equal(next.exitCode, 0, next.output);
}));

test('@ac AC-01 @case AC-01.4 a prepared check may run past 30 seconds', { skip, timeout: 90_000 }, () => withMountedTree(async ({ snapshotDirectory, preparedMounts }) => {
	const { checkRunner } = createPinnedLinuxRunners();
	const result = await checkRunner({ argv: ['node', '-e', 'setTimeout(() => {}, 31_000)'], snapshotDirectory,
		maxOutputBytes: 64 * 1024, signal: AbortSignal.timeout(80_000), preparedMounts });
	assert.equal(result.exitCode, 0, result.output);
}));

test('@ac AC-04 @case AC-04.1 @case AC-04.2 @case AC-04.4 a persistent snapshot passes the observer across mounted runs', { skip, timeout: 90_000 }, () => withMountedTree(async ({ snapshotDirectory, preparedMounts }) => {
	fs.writeFileSync(path.join(snapshotDirectory, 'src.txt'), 'source', { mode: 0o600 });
	const manifest = [{ path: 'src.txt', mode: 0o600, size: 6, hash: hashEvidenceBytes(Buffer.from('source')) }];
	const { checkRunner } = createPinnedLinuxRunners();
	const run = argv => checkRunner({ argv, snapshotDirectory, maxOutputBytes: 64 * 1024, signal: AbortSignal.timeout(20_000), preparedMounts });
	const reached = "process.exit(require('fs').existsSync('/source/node_modules/dep.txt') ? 0 : 1)";
	for (const argv of [['node', '-e', reached], ['node', '-e', reached]]) {
		const result = await run(argv);
		assert.equal(result.exitCode, 0, result.output);
		assertPinnedSnapshotFiles(snapshotDirectory, manifest, AbortSignal.timeout(5_000));
	}
	const junk = await run(['node', '-e', "require('fs').writeFileSync('/source/junk.txt', 'x')"]);
	assert.notEqual(junk.exitCode, 0);
	assert.equal(fs.existsSync(path.join(snapshotDirectory, 'junk.txt')), false);
}));
