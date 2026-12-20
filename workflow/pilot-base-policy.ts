import { createHash } from 'node:crypto';
import { SdlcError } from '../policy/errors.ts';
import type { GitCliFn } from './git-manager.ts';
import { pilotBaseFiles } from './pilot-base-files.ts';

const MAX_BASE_POLICY_BYTES = 262_144;
type PolicyPin = { path: string; baseFileSha256: string };

export function assertPilotBasePolicy(
	rootDir: string, gitCli: GitCliFn, baseCommitSha: string, pin: PolicyPin,
): Buffer {
	const base = pilotBaseFiles(rootDir, gitCli, baseCommitSha, MAX_BASE_POLICY_BYTES);
	try {
		base.assertCommit();
		const bytes = base.read(pin.path);
		if (!bytes.length || createHash('sha256').update(bytes).digest('hex') !== pin.baseFileSha256) {
			throw new TypeError('Policy hash mismatch');
		}
		return bytes;
	} catch (error: unknown) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot policy does not match the approved regular blob at the pinned base', {}, { cause: error });
	}
}
