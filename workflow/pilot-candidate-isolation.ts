import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';

type Arm = 'api' | 'codex';
const arms: readonly Arm[] = ['api', 'codex'];
const maxEntries = 120_000;

function requireIsolated(condition: boolean) {
	if (!condition) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate workspaces are not isolated private trees');
}

/** Return only opaque root identities. Never expose candidate paths, device or inode data. */
export function auditPilotCandidateIsolation(roots: Record<Arm, string>) {
	const owner = process.getuid?.();
	const seen = new Set<string>();
	const audited = { api: '', codex: '' };
	requireIsolated(roots.api !== roots.codex &&
		!roots.api.startsWith(`${roots.codex}${path.sep}`) && !roots.codex.startsWith(`${roots.api}${path.sep}`));
	for (const arm of arms) {
		const root = roots[arm];
		const stat = fs.lstatSync(root, { bigint: true });
		requireIsolated(path.isAbsolute(root) && path.parse(root).root !== root && fs.realpathSync(root) === root &&
			stat.isDirectory() && Number(stat.uid) === owner && (stat.mode & 0o777n) === 0o700n);
		let visited = 0;
		const audit = (entry: string): void => {
			const member = fs.lstatSync(entry, { bigint: true });
			const identity = `${member.dev}:${member.ino}`;
			requireIsolated(++visited <= maxEntries && Number(member.uid) === owner && !seen.has(identity));
			seen.add(identity);
			if (member.isSymbolicLink()) {
				requireIsolated(fs.realpathSync(entry).startsWith(`${root}${path.sep}`));
			} else if (member.isDirectory()) {
				requireIsolated((member.mode & 0o022n) === 0n);
				for (const child of fs.readdirSync(entry)) {
					requireIsolated(child.toLowerCase() !== '.git');
					audit(path.join(entry, child));
				}
			} else {
				requireIsolated(member.isFile() && member.nlink === 1n && (member.mode & 0o022n) === 0n);
			}
		};
		audit(root);
		audited[arm] = sha256({ profile: 'private-candidate-v1', device: stat.dev.toString(), inode: stat.ino.toString() });
	}
	return audited;
}
