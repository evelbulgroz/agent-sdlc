import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { relativePathProblem } from '../host/verification-preparation-schema.ts';

function privatePath(relative: string, patterns: readonly string[]): boolean {
	const parts = relative.split('/');
	if (parts.some((part) => {
		const name = part.toLowerCase();
		return name === '.git' || name === '.agent-sdlc' || name === '.ssh' || name === '.aws' ||
			name === '.npmrc' || name === '.netrc' || name === '.pypirc' || name.startsWith('.env') ||
			/\.(?:key|pem|cert|crt)$/.test(name);
	})) return true;
	return patterns.some((pattern) => {
		const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
		if (!normalized) return false;
		return normalized.startsWith('*') ? relative.endsWith(normalized.slice(1)) :
			relative === normalized || relative.startsWith(`${normalized}/`);
	});
}

function safeRelative(relative: string): void {
	if (relativePathProblem(relative) || /[\0\r\n]/.test(relative)) throw new Error('Invalid candidate path');
}

function isWithin(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function copyRegular(source: string, destination: string, expected: fs.Stats): void {
	const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const initial = fs.fstatSync(input);
		if (!initial.isFile() || initial.dev !== expected.dev || initial.ino !== expected.ino) {
			throw new Error('Candidate changed while copying');
		}
		const output = fs.openSync(destination, 'wx', initial.mode & 0o777);
		try {
			const buffer = Buffer.allocUnsafe(64 * 1024);
			let read: number;
			while ((read = fs.readSync(input, buffer, 0, buffer.length, null)) > 0) {
				let offset = 0;
				while (offset < read) offset += fs.writeSync(output, buffer, offset, read - offset);
			}
			const after = fs.fstatSync(input);
			if (initial.size !== after.size || initial.mtimeMs !== after.mtimeMs || initial.ctimeMs !== after.ctimeMs) {
				throw new Error('Candidate changed while copying');
			}
			fs.fchmodSync(output, initial.mode & 0o777);
		} finally {
			fs.closeSync(output);
		}
	} finally {
		fs.closeSync(input);
	}
}

/** Populate an empty private directory with only candidate inputs and explicit dependency directories. */
export function populatePrerequisiteCandidateView({
	worktreeDir, viewDir, dependencyPaths, secretPaths, dependenciesOnly = false,
}: {
	readonly worktreeDir: string;
	readonly viewDir: string;
	readonly dependencyPaths: readonly string[];
	readonly secretPaths: readonly string[];
	/** Copy only the declared dependency directories, for callers whose source comes from a git snapshot. */
	readonly dependenciesOnly?: boolean;
}): void {
	const root = fs.realpathSync(worktreeDir);
	const view = fs.realpathSync(viewDir);
	if (isWithin(view, root) || isWithin(root, view) || fs.readdirSync(view).length !== 0) {
		throw new Error('Candidate view must be an empty private directory outside the worktree');
	}
	const output = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
		cwd: root, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
		env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
	});
	const decoded = output.toString('utf8');
	if (!Buffer.from(decoded).equals(output)) throw new Error('Unsupported candidate filename');
	const seen = new Set<string>();
	const symlinks: { relative: string; target: string }[] = [];
	const copy = (relative: string, allowMissing: boolean): void => {
		safeRelative(relative);
		if (privatePath(relative, secretPaths) || seen.has(relative)) return;
		const source = path.join(root, relative);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(source);
		} catch (error: unknown) {
			if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw error;
		}
		if (!isWithin(fs.realpathSync(path.dirname(source)), root)) throw new Error('Unsafe candidate parent');
		seen.add(relative);
		const destination = path.join(view, relative);
		fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
		if (stat.isDirectory()) {
			if (allowMissing) throw new Error('Unsupported candidate directory');
			fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
			for (const entry of fs.readdirSync(source, { encoding: 'buffer' })) {
				const name = entry.toString('utf8');
				if (!Buffer.from(name).equals(entry)) throw new Error('Unsupported candidate filename');
				copy(`${relative}/${name}`, false);
			}
		} else if (stat.isFile()) {
			copyRegular(source, destination, stat);
		} else if (stat.isSymbolicLink()) {
			const target = fs.readlinkSync(source);
			const lexical = path.resolve(path.dirname(source), target);
			let actual: string;
			try {
				actual = fs.realpathSync(source);
			} catch (error: unknown) {
				// Installed trees keep stale links to workspace packages that no longer exist; they stay dangling.
				if (!dependenciesOnly || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unsafe candidate symlink');
				actual = lexical;
			}
			if (path.isAbsolute(target) || !isWithin(lexical, root) || !isWithin(actual, root) ||
				privatePath(path.relative(root, lexical), secretPaths) || privatePath(path.relative(root, actual), secretPaths)) {
				throw new Error('Unsafe candidate symlink');
			}
			symlinks.push({ relative, target });
		} else {
			throw new Error('Unsupported candidate entry');
		}
	};
	if (!dependenciesOnly) for (const relative of decoded.split('\0').filter(Boolean)) copy(relative, true);
	for (const relative of dependencyPaths) {
		safeRelative(relative);
		if (privatePath(relative, secretPaths) || !fs.lstatSync(path.join(root, relative)).isDirectory()) {
			throw new Error('Invalid dependency directory');
		}
		copy(relative, false);
	}
	for (const { relative, target } of symlinks) fs.symlinkSync(target, path.join(view, relative));
}
