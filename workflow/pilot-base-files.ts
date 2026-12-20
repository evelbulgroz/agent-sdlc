import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';

export function pilotBaseFiles(rootDir: string, gitCli: GitCliFn, baseCommitSha: string, maxBytes: number) {
	if (!/^[a-f0-9]{40}$/.test(baseCommitSha)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot base is not a full commit SHA');
	}
	const git = (args: string[]) => Buffer.from(gitCli('git', ['--no-replace-objects', '--literal-pathspecs', ...args], {
		cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: maxBytes,
	}));
	return {
		assertCommit() {
			if (git(['cat-file', '-t', baseCommitSha]).toString().trim() !== 'commit') throw new TypeError('Expected commit');
		},
		read(path: string) {
			const listing = git(['ls-tree', '--full-tree', '-z', baseCommitSha, '--', path]).toString('utf8');
			const [entry = ''] = listing.split('\0');
			const [metadata, file] = entry.split('\t');
			const blob = /^100(?:644|755) blob ([a-f0-9]{40})$/.exec(metadata ?? '')?.[1];
			if (!blob || file !== path || listing !== `${entry}\0`) throw new TypeError('Expected regular base blob');
			const sizeText = git(['cat-file', '-s', blob]).toString().trim();
			if (!/^\d+$/.test(sizeText)) throw new TypeError('Expected base blob size');
			const size = Number(sizeText);
			if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new RangeError('Base blob size');
			const bytes = git(['cat-file', 'blob', blob]);
			if (bytes.length !== size) throw new TypeError('Base blob size mismatch');
			return bytes;
		},
	};
}
