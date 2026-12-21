import { createHash, createPublicKey, KeyObject, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

export type PilotOperatorTrust = Readonly<{ publicKeyPath: string; publicKeySpkiSha256: string }>;

export function loadPilotOperatorKey(trust: PilotOperatorTrust): KeyObject {
	const denied = () => new SdlcError('AUTHORIZATION_INVALID', 'Pilot operator public key is missing, unsafe or does not match the trusted fingerprint');
	const { publicKeyPath, publicKeySpkiSha256 } = trust ?? {};
	if (typeof publicKeyPath !== 'string' || !path.isAbsolute(publicKeyPath) ||
		typeof publicKeySpkiSha256 !== 'string' || !HASH_PATTERN.test(publicKeySpkiSha256)) throw denied();
	const maxKeyBytes = 4096;
	try {
		const fd = fs.openSync(publicKeyPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		try {
			const stat = fs.fstatSync(fd);
			if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0 || (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
				stat.size <= 0 || stat.size > maxKeyBytes) throw denied();
			const bytes = Buffer.alloc(maxKeyBytes + 1);
			const count = fs.readSync(fd, bytes);
			if (count !== stat.size) throw denied();
			const pem = bytes.subarray(0, count).toString('utf8');
			if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem)) throw denied();
			const key = createPublicKey(pem);
			const fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
			if (key.asymmetricKeyType !== 'ed25519' || fingerprint !== publicKeySpkiSha256) throw denied();
			return key;
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		throw denied();
	}
}

/** The key is provisioned by the trusted launcher, never taken from the grant or signature. */
export function authenticatePilotTaskGrant(
	input: unknown, signature: unknown, operatorKey: KeyObject, nowMs: number,
) {
	if (!(operatorKey instanceof KeyObject) || operatorKey.type !== 'public' || operatorKey.asymmetricKeyType !== 'ed25519' ||
		typeof signature !== 'string' || signature.length !== 128 || !/^[0-9a-f]{128}$/u.test(signature)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot authorization requires a trusted Ed25519 public key and detached signature');
	}
	const prepared = preparePilotTaskLaunchGrant(input);
	const { grant, approvalHash } = prepared;
	const { budget } = grant.activation;
	const message = Buffer.from(`agent-sdlc/pilot-task-approval/v1\n${approvalHash}\n`, 'ascii');
	if (!verify(null, message, operatorKey, Buffer.from(signature, 'hex'))) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot signature does not approve this exact task grant');
	}
	if (!Number.isSafeInteger(nowMs) || nowMs <= 0 || nowMs >= budget.deadlineAtMs) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot signed task grant has expired or the clock is invalid');
	}
	if (!grant.armOrder || !grant.pins.hostVerificationHash || !grant.codexTaskReservations || !budget.armBudgets) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot signed task grant must bind arm order, package verification and phase reservations');
	}
	return prepared;
}
