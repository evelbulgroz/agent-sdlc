import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SdlcError } from '../../policy/errors.ts';
import { assertPilotSmokePolicy, preparePilotSmokeManifest } from '../../policy/pilot-smoke-manifest.ts';
import type { GitCliFn } from '../../workflow/git-manager.ts';
import { assertPilotBasePolicy } from '../../workflow/pilot-base-policy.ts';
import { type ParsedArguments, requiredValue } from '../arguments.ts';
import type { CommandDispatchOptions } from './index.ts';

function openRegular(file: string, maxBytes: number, executable: boolean) {
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stats = fs.fstatSync(fd);
		if (!stats.isFile() || stats.size <= 0 || stats.size > maxBytes || (executable && !(stats.mode & 0o111))) {
			throw new TypeError('Expected a bounded regular file');
		}
		return { fd, size: stats.size };
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

export function readSmokeManifest(file: string): unknown {
	try {
		const { fd, size } = openRegular(file, 8192, false);
		try {
			const bytes = Buffer.alloc(size + 1);
			const count = fs.readSync(fd, bytes);
			if (count !== size) throw new RangeError('Manifest size changed');
			return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		throw new SdlcError('INVALID_INPUT', 'Cannot read a bounded regular UTF-8 pilot smoke manifest', {}, { cause: error });
	}
}

export function readCleanSmokeCommit(git: GitCliFn, root: string, label: string): string {
	const read = (...args: string[]) => Buffer.from(git('git', args, {
		cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 262_144,
	})).toString();
	try {
		const commit = read('rev-parse', '--verify', 'HEAD^{commit}').trim();
		if (read('rev-parse', '--show-prefix').trim() !== '' || !/^[0-9a-f]{40}$/u.test(commit) ||
			read('status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none') !== '') {
			throw new TypeError('Checkout is not clean at the pinned commit');
		}
		return commit;
	} catch (error) {
		throw new SdlcError('AUTHORIZATION_INVALID', `Pilot smoke requires a clean ${label} checkout at its pinned commit`, {}, { cause: error });
	}
}

export function smokeGit(runGit: GitCliFn = execFileSync): GitCliFn {
	return (_command, args, settings) => runGit('/usr/bin/git', [
		'--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', ...args,
	], { ...settings, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
}

async function assertExecutable(file: string, expected: string, label: string) {
	try {
		const { fd, size } = openRegular(file, 2 ** 31, true);
		const digest = createHash('sha256');
		let total = 0;
		for await (const bytes of fs.createReadStream(file, { fd, end: size })) {
			total += bytes.length;
			digest.update(bytes);
		}
		if (total !== size || digest.digest('hex') !== expected) throw new TypeError('Executable hash mismatch');
	} catch (error) {
		throw new SdlcError('AUTHORIZATION_INVALID', `Pilot smoke ${label} executable does not match its pin`, {}, { cause: error });
	}
}

export async function pilotSmokePreflight(parsed: ParsedArguments, options: CommandDispatchOptions) {
	const prepared = preparePilotSmokeManifest(
		readSmokeManifest(requiredValue(parsed, '--file')), Date.now(), parsed.values.get('--approved-hash'),
	);
	const { manifest, probe } = prepared;
	const engineRoot = path.resolve(options.rootDir, parsed.values.get('--root') ?? '.');
	const governorRoot = path.resolve(requiredValue(parsed, '--governor-root'));
	const binary = path.resolve(requiredValue(parsed, '--codex-binary'));
	const git = smokeGit(options.gitCli);
	if (readCleanSmokeCommit(git, engineRoot, 'engine') !== manifest.sources.engineCommit ||
		readCleanSmokeCommit(git, governorRoot, 'governor') !== manifest.sources.governorCommit) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Clean smoke source commit differs from its pin');
	}
	assertPilotSmokePolicy(assertPilotBasePolicy(governorRoot, git, manifest.sources.governorCommit, {
		path: probe.policyPath, baseFileSha256: manifest.policy.fileSha256,
	}));
	await Promise.all([
		assertExecutable(binary, manifest.codex.executableSha256, 'Codex'),
		assertExecutable(path.join(path.dirname(binary), 'codex-code-mode-host'), manifest.codex.companionSha256, 'companion'),
	]);
	if (Date.now() >= manifest.budget.deadlineAtMs) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot smoke deadline expired during preflight');
	}
	return {
		...prepared, status: 'offline-only', dispatchEnabled: false, registrationCreated: false,
		providerOperations: 0, scoreable: false,
		unverifiedPins: ['providerDestination', 'effectivePolicyHash', 'launchConfigHash', 'codexVersion'],
		billingWarning: 'The estimated reservation ceiling is not a hard provider billing cap.',
		message: `Smoke preflight only; no launch authorized. Manifest digest: ${prepared.manifestHash}`,
	};
}
