import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { PILOT_PACKAGE_MOUNT_AUDIT } from './pilot-package-mount-audit.ts';

const exec = promisify(execFile);
const bubblewrap = '/usr/bin/bwrap';
const pnpmVersion = '9.15.9';
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;
const timeoutMs = 108_000;
const hosts = '127.0.0.1 localhost\n::1 localhost\n';
const sandboxScript = `
node -e '${PILOT_PACKAGE_MOUNT_AUDIT}' < /proc/self/mountinfo
ip -j link | node -e 'const a=JSON.parse(require("node:fs").readFileSync(0)); if(a.length!==1||a[0].ifname!=="lo")process.exit(1)'
test "$(ip -j route)" = '[]'
test "$(pnpm --version)" = '${pnpmVersion}'
pnpm install --frozen-lockfile --offline
exec pnpm --filter "$1" run test --reporter=default --reporter=json --outputFile.json=/evidence/package.json
`;

const limits = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv',
	'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
	'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/work',
	'--setenv', 'PATH', '/tools/bin:/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_CACHE_HOME', '/tmp/cache',
	'--setenv', 'CI', 'true', '--setenv', 'npm_config_store_dir', '/store', '--setenv', 'npm_config_cache', '/tmp/npm',
	'--setenv', 'npm_config_package_import_method', 'copy', '--setenv', 'npm_config_offline', 'true',
	'--setenv', 'npm_config_verify_store_integrity', 'true', '--setenv', 'npm_config_side_effects_cache', 'false',
	'--setenv', 'npm_config_enable_pre_post_scripts', 'true'] as const;

function assertCanonical(file: string, directory: boolean) {
	const stats = fs.lstatSync(file);
	if (!path.isAbsolute(file) || fs.realpathSync(file) !== file || !(directory ? stats.isDirectory() : stats.isFile())) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot runtime or workspace is not a canonical path');
	}
}

async function fileDigest(file: string) {
	const hash = createHash('sha256');
	const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		if (!(await fd.stat()).isFile()) throw new TypeError('Expected a regular pilot runtime file');
		for await (const chunk of fd.createReadStream({ autoClose: false })) hash.update(chunk);
		return hash.digest('hex');
	} finally {
		await fd.close();
	}
}

async function pnpmDigest(root: string) {
	const files: [string, string][] = [];
	let bytes = 0;
	async function walk(dir: string) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) await walk(file);
			else {
				if (!entry.isFile() || files.length >= 5_000) throw new TypeError('Invalid pnpm runtime member');
				bytes += fs.statSync(file).size;
				if (bytes > 64 * 1024 * 1024) throw new TypeError('Oversized pnpm runtime');
				files.push([path.relative(root, file), await fileDigest(file)]);
			}
		}
	}
	await walk(root);
	return sha256(files);
}

function readReport(file: string) {
	try {
		const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > MAX_REPORT_BYTES) return '';
			const bytes = fs.readFileSync(fd);
			if (bytes.length !== stat.size) return '';
			return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return '';
	}
}

/** Fixed pnpm package command with an approval-bound host package and a read-only offline dependency store. */
export function createPilotPnpmPackageRunner({
	node, pnpmRoot, store, packagePath, packageName,
}: {
	node: string; pnpmRoot: string; store: string; packagePath: string; packageName: string;
}) {
	if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(packageName) ||
		(packagePath !== '.' && !packagePath.split('/').every(part => /^[a-z0-9][a-z0-9._-]*$/u.test(part)))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot runner requires one exact workspace package');
	}
	const command = Object.freeze(['pnpm', '--filter', packageName, 'run', 'test']);
	async function measure() {
		assertCanonical(node, false);
		assertCanonical(pnpmRoot, true);
		assertCanonical(store, true);
		assertCanonical(path.join(store, 'v3', 'files'), true);
		const [nodeHash, pnpmHash, bwrapHash, ipHash, shellHash] = await Promise.all([
			fileDigest(node), pnpmDigest(pnpmRoot), fileDigest(bubblewrap), fileDigest('/usr/bin/ip'), fileDigest('/usr/bin/bash'),
		]);
		return sha256({ profile: 'pnpm-pilot-v1', packagePath, command, paths: { node, pnpmRoot, store }, nodeHash, pnpmHash, bwrapHash, ipHash,
			shellHash, limits, sandboxScript, timeoutMs, hosts, maxOutput: MAX_OUTPUT, maxReportBytes: MAX_REPORT_BYTES });
	}

	return {
		packagePath,
		command,
		measure,
		async run(worktreeDir: string, approvedHash: string, signal: AbortSignal): Promise<{
			exitCode: number;
			output: string;
			report: string;
			packageIsolation?: { verificationRuntimeHash: string; profile: 'audited-pnpm-mounts-v1' };
		}> {
			signal.throwIfAborted();
			if (await measure() !== approvedHash) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot package runtime differs from approval');
			assertCanonical(worktreeDir, true);
			if ([store, pnpmRoot].some(root => path.relative(root, worktreeDir).split(path.sep)[0] !== '..' ||
				path.relative(worktreeDir, root).split(path.sep)[0] !== '..')) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot verification workspace overlaps a read-only runtime mount');
			}
			const manifestPath = path.join(worktreeDir, packagePath, 'package.json');
			assertCanonical(manifestPath, false);
			const manifest: unknown = JSON.parse(readReport(manifestPath));
			if (!manifest || typeof manifest !== 'object' || !('name' in manifest) || manifest.name !== packageName) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Pinned workspace package path and name do not match');
			}
			const root = fs.mkdtempSync('/tmp/sdlc-pnpm-package-');
			try {
				const file = path.join(root, 'hosts');
				const evidence = path.join(root, 'evidence');
				fs.writeFileSync(file, hosts, { mode: 0o400, flag: 'wx' });
				fs.mkdirSync(evidence, { mode: 0o700 });
				const args = [
					...limits, '--ro-bind', file, '/etc/hosts', '--ro-bind', node, '/tools/bin/node', '--ro-bind', pnpmRoot, '/tools/pnpm',
					'--symlink', '../pnpm/bin/pnpm.cjs', '/tools/bin/pnpm', '--bind', worktreeDir, '/work',
					'--ro-bind', store, '/store', '--bind', evidence, '/evidence', '--', '/usr/bin/bash', '-euo', 'pipefail', '-c', sandboxScript,
					'sdlc-pnpm-pilot', packageName,
				];
				try {
					const { stdout, stderr } = await exec(bubblewrap, args, {
						env: {}, timeout: timeoutMs, signal, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT,
					});
					const report = readReport(path.join(evidence, 'package.json'));
					return {
						exitCode: report ? 0 : 1, output: `${stdout}\n${stderr}`.slice(-8192), report,
						...(report ? { packageIsolation: { verificationRuntimeHash: approvedHash, profile: 'audited-pnpm-mounts-v1' } } : {}),
					};
				} catch (error: unknown) {
					signal.throwIfAborted();
					const record = error && typeof error === 'object' ? error : {};
					const status = 'code' in record && typeof record.code === 'number' && record.code > 0 && record.code <= 255 ? record.code : 1;
					const stdout = 'stdout' in record && typeof record.stdout === 'string' ? record.stdout : '';
					const stderr = 'stderr' in record && typeof record.stderr === 'string' ? record.stderr : '';
					return { exitCode: status, output: `${stdout}\n${stderr}`.slice(-8192), report: '' };
				}
			} finally {
				fs.rmSync(root, { recursive: true, force: true });
			}
		},
	};
}
