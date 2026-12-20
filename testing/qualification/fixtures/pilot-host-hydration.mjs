import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hydrateWorktree } from '../../../workflow/hydration.ts';

function directory(file) {
	assert.ok(path.isAbsolute(file));
	const resolved = fs.realpathSync(file);
	assert.ok(fs.statSync(resolved).isDirectory());
	return resolved;
}

function environmentProbe() {
	const fs = require('node:fs');
	const assert = require('node:assert/strict');
	const path = require('node:path');
	const [arm, sibling, source, phase, buildOutput] = process.argv.slice(1);
	const writable = ['/work', '/store', '/cache', '/config', '/data', '/agent-home', '/tmp'];
	const mounts = new Map(fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line => {
		const [, , , , mount, options] = line.split(' ');
		return [mount, options.split(',')[0]];
	}));
	for (const mount of writable) assert.equal(mounts.get(mount), 'rw', mount);
	for (const mount of ['/usr', '/tools/pnpm', '/tools/bin/node']) assert.equal(mounts.get(mount), 'ro', mount);
	for (const hidden of [sibling, source]) assert.equal(fs.existsSync(hidden), false);
	const links = JSON.parse(require('node:child_process').execFileSync('/usr/sbin/ip', ['-j', 'link'], { encoding: 'utf8' }));
	assert.deepEqual(links.map(link => link.ifname), ['lo']);
	for (const dir of writable.slice(0, -1)) {
		assert.equal(fs.readFileSync(`${dir}/.isolation-sentinel`, 'utf8').trim(), arm);
		fs.writeFileSync(`${dir}/.isolation-write`, `${arm}\n`);
	}
	if (phase === 'before') {
		fs.mkdirSync(process.env.CODEX_HOME);
		console.log(JSON.stringify({ writable, networkInterfaces: ['lo'] }));
		return;
	}
	let resolvedWorkspaceLinks = 0;
	function audit(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) audit(file);
			if (entry.isSymbolicLink()) {
				assert.ok(fs.realpathSync(file).startsWith('/work/'), `link leaves workspace: ${file}`);
				resolvedWorkspaceLinks++;
			}
		}
	}
	audit('/work');
	assert.ok(resolvedWorkspaceLinks > 0);
	assert.ok(fs.statSync(path.join('/work', buildOutput)).isFile());
	console.log(JSON.stringify({ resolvedWorkspaceLinks }));
}

const [arm, armInput, sibling, base, pnpmInput, targetPackage, buildOutput] = process.argv.slice(2);
assert.ok(['api', 'codex'].includes(arm));
assert.match(base ?? '', /^[0-9a-f]{40}$/u);
const relativePath = /^(?:[a-zA-Z0-9_-][a-zA-Z0-9._-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/u;
assert.match(targetPackage ?? '', relativePath);
assert.match(buildOutput ?? '', relativePath);
assert.ok(buildOutput.startsWith(`${targetPackage}/`));
const armRoot = directory(armInput);
const worktreeDir = directory(path.join(armRoot, 'tree'));
const sourceRoot = directory(process.env.AGENT_SDLC_REPO_ROOT);
const pnpmRoot = directory(pnpmInput);
assert.ok(path.isAbsolute(sibling));
const gitHead = dir => execFileSync('/usr/bin/git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(gitHead(worktreeDir), base);
assert.equal(gitHead(sourceRoot), base);
const bind = (name, destination) => {
	const local = path.join(armRoot, name);
	assert.equal(directory(local), local, `redirected sandbox input: ${name}`);
	return ['--bind', local, destination];
};
const sandbox = [
	'--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
	'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
	'--symlink', 'usr/bin', '/bin', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
	'--ro-bind', fs.realpathSync(process.execPath), '/tools/bin/node',
	'--ro-bind', pnpmRoot, '/tools/pnpm', '--symlink', '../pnpm/bin/pnpm.cjs', '/tools/bin/pnpm',
	...bind('tree', '/work'), ...bind('home', '/agent-home'), ...bind('cache', '/cache'),
	...bind('config', '/config'), ...bind('data', '/data'), ...bind('store', '/store'),
	'--chdir', '/work',
	'--setenv', 'PATH', '/tools/bin:/usr/bin', '--setenv', 'HOME', '/agent-home',
	'--setenv', 'CODEX_HOME', '/agent-home/codex', '--setenv', 'XDG_CACHE_HOME', '/cache',
	'--setenv', 'XDG_CONFIG_HOME', '/config', '--setenv', 'XDG_DATA_HOME', '/data',
	'--setenv', 'npm_config_cache', '/cache/npm', '--setenv', 'npm_config_store_dir', '/store',
	'--setenv', 'npm_config_package_import_method', 'copy', '--setenv', 'npm_config_offline', 'true',
	'--setenv', 'CI', 'true', '--',
];
const run = (command, args) => execFileSync('/usr/bin/bwrap', [...sandbox, command, ...args], {
	cwd: worktreeDir, env: {}, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
	timeout: 240_000, maxBuffer: 8 * 1024 * 1024,
});
const probe = phase => JSON.parse(run('/tools/bin/node', [
	'-e', `(${environmentProbe.toString()})()`, arm, sibling, sourceRoot, phase, buildOutput,
]));
assert.equal(run('/tools/bin/pnpm', ['--version']).trim(), '9.15.9');
assert.equal(run('/tools/bin/pnpm', ['store', 'path']).trim(), '/store/v3');
const before = probe('before');
const receipt = await hydrateWorktree({
	worktreeDir, metadataDir: armRoot, targetPackage,
	runner(command, args, options) {
		assert.equal(options.cwd, worktreeDir);
		assert.ok(['pnpm', 'node'].includes(command), 'unexpected pinned host hydration command');
		return run(`/tools/bin/${command}`, args);
	},
});
assert.equal(receipt.status, 'HYDRATED');
assert.equal(receipt.stepsCompleted[0], 'install');
assert.equal(receipt.stepsCompleted.at(-1), 'impact-build');
console.log(JSON.stringify({ arm, base, scoreable: false, ...receipt, ...before, ...probe('after') }));
