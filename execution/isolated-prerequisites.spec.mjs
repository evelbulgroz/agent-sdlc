import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runIsolatedPrerequisite } from './isolated-prerequisites.ts';

function fixture(source, fn) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-isolated-prerequisite-'));
	try {
		fs.mkdirSync(path.join(root, 'packages/app'), { recursive: true });
		fs.writeFileSync(path.join(root, '.gitignore'), 'secret.txt\npackages/app/generated/\n');
		fs.writeFileSync(path.join(root, 'packages/app/setup.mjs'), source);
		const git = (args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
		git(['init', '--quiet']);
		git(['add', '-A']);
		git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'fixture']);
		fs.writeFileSync(path.join(root, 'secret.txt'), 'private ignored content');
		const step = {
			id: 'setup', targetPackages: ['packages/app'], packagePath: 'packages/app',
			argv: ['/usr/bin/node', '/workspace/packages/app/setup.mjs'],
			outputPathPrefixes: ['generated'], requiredOutputs: ['generated/config.json'],
			runtimePaths: ['/usr/bin/node', '/usr/share/nodejs', '/lib', '/lib64'], dependencyPaths: [], dependsOn: [],
		};
		return fn(root, step);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test('@ac AC-01 @case AC-01.2 runs setup without host, Git or ignored-secret access and publishes output', () => {
	fixture(`
		import fs from 'node:fs';
		const exists = (p) => fs.existsSync(p);
		fs.writeFileSync('/workspace/packages/app/generated/config.json',
			JSON.stringify({ secret: exists('/workspace/secret.txt'), git: exists('/workspace/.git'), host: exists('/etc/passwd') }));
	`, (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step });
		assert.equal(result.reason, null, JSON.stringify(result));
		assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'packages/app/generated/config.json'), 'utf8')),
			{ secret: false, git: false, host: false });
	});
});

test('@ac AC-02 @case AC-02.1 rejects caught undeclared path and descriptor writes', () => {
	for (const attempt of [
		"try { fs.writeFileSync('/workspace/forbidden.txt', 'x'); } catch {}",
		"const fd = fs.openSync('/workspace/packages/app/setup.mjs', 'r'); try { fs.writeSync(fd, 'x'); } catch {}",
		"try { fs.writeSync(4, 'audit-tamper'); } catch {}",
	]) {
		fixture(`import fs from 'node:fs'; ${attempt}
			fs.writeFileSync('/workspace/packages/app/generated/config.json', '{}');`, (root, step) => {
			const result = runIsolatedPrerequisite({ worktreeDir: root, step });
			assert.equal(result.reason, 'denied-write');
			assert.equal(fs.existsSync(path.join(root, 'packages/app/generated/config.json')), false);
		});
	}
});

test('@ac AC-02 @case AC-02.2 rejects output symlink escapes without publishing', () => {
	fixture("import fs from 'node:fs'; fs.symlinkSync('/etc/passwd', '/workspace/packages/app/generated/config.json');", (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step });
		assert.equal(result.reason, 'unsafe-output');
		assert.equal(fs.existsSync(path.join(root, 'packages/app/generated/config.json')), false);
	});
});

test('@ac AC-02 @case AC-02.2 refuses an existing output directory symlink before executing', () => {
	fixture("import fs from 'node:fs'; fs.writeFileSync('/workspace/packages/app/generated/config.json', '{}');", (root, step) => {
		const external = path.join(root, 'outside');
		fs.mkdirSync(external);
		fs.writeFileSync(path.join(external, 'keep'), 'unchanged');
		fs.symlinkSync(external, path.join(root, 'packages/app/generated'));
		const result = runIsolatedPrerequisite({ worktreeDir: root, step });
		assert.equal(result.reason, 'sandbox-unavailable');
		assert.equal(fs.readFileSync(path.join(external, 'keep'), 'utf8'), 'unchanged');
		assert.equal(fs.existsSync(path.join(external, 'config.json')), false);
	});
});

test('@ac AC-02 @case AC-02.4 unavailable mounts fail closed before executing the step', () => {
	fixture("throw new Error('must not run');", (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step: { ...step, runtimePaths: ['/usr/not-a-runtime'] } });
		assert.equal(result.reason, 'sandbox-unavailable');
		assert.equal(fs.existsSync(path.join(root, 'packages/app/generated/config.json')), false);
	});
});

test('@ac AC-03 @case AC-03.1 nonzero exit is explicit without exposing command output', () => {
	fixture("console.error('PRIVATE-PREREQUISITE-OUTPUT'); process.exit(2);", (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step });
		assert.equal(result.reason, 'prerequisite-failed');
		assert.equal(result.exitCode, 2);
		assert.equal(JSON.stringify(result).includes('PRIVATE-PREREQUISITE-OUTPUT'), false);
	});
});

test('@ac AC-03 @case AC-03.2 missing required output blocks preparation', () => {
	fixture('// successful exit without required output', (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step });
		assert.equal(result.reason, 'missing-output');
		assert.deepEqual(result.paths, ['generated/config.json']);
	});
});

test('@ac AC-03 @case AC-03.1 timeout terminates the sandbox without publishing output', () => {
	fixture("setInterval(() => {}, 1000);", (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step, timeoutMs: 2000 });
		assert.equal(result.reason, 'timeout');
		assert.equal(fs.existsSync(path.join(root, 'packages/app/generated/config.json')), false);
	});
});

test('@ac AC-02 @case AC-02.5 scratchView lets a step write outside its outputs without publishing the write', () => {
	fixture(`import fs from 'node:fs';
		fs.writeFileSync('/workspace/packages/app/scratch.tsbuildinfo', '{}');
		fs.writeFileSync('/workspace/packages/app/generated/config.json', '{}');`, (root, step) => {
		const result = runIsolatedPrerequisite({ worktreeDir: root, step: { ...step, scratchView: true } });
		assert.equal(result.reason, null, JSON.stringify(result));
		assert.equal(fs.existsSync(path.join(root, 'packages/app/generated/config.json')), true);
		assert.equal(fs.existsSync(path.join(root, 'packages/app/scratch.tsbuildinfo')), false);
	});
});
