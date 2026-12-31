import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';

const CANDIDATE_SENTENCE = 'export const graphCandidate = true;\n';

export function classifyPinnedFixtureSnapshot(snapshotDirectory, relativeFile) {
	const target = path.join(snapshotDirectory, relativeFile);
	if (!fs.existsSync(target)) return 'base';
	return fs.readFileSync(target, 'utf8') === CANDIDATE_SENTENCE ? 'candidate' : 'rejected';
}

// Inclusive [min, max] verification-runner calls: the base probe adds at most one call.
export function acceptedVerifiedCount(kind) {
	return kind === 'ordinary' ? [1, 2] : [0, 1];
}

export function assertVerifiedCount(kind, count, others, expectedOthers) {
	if (others) assert.deepEqual(others, expectedOthers);
	const [min, max] = acceptedVerifiedCount(kind);
	if (count < min || count > max) throw new Error(`${kind} verification count ${count} outside ${min}..${max}`);
}

// Returns the passing base-snapshot result, or null after asserting the snapshot is the candidate.
export function baseVerification(snapshotDirectory, relativeFile) {
	const kind = classifyPinnedFixtureSnapshot(snapshotDirectory, relativeFile);
	if (kind === 'base') return { exitCode: 0, output: '' };
	assert.equal(kind, 'candidate');
	return null;
}

// A probe may force a verification result per snapshot kind; `run(kind, args)` returns a result or undefined.
export function pinnedFixtureVerifier({ argv, file, native, probe, onCall }) {
	return async args => {
		onCall();
		assert.equal(args.readOnlySource, true);
		assert.deepEqual(args.argv, argv);
		const forced = await probe?.run?.(classifyPinnedFixtureSnapshot(args.snapshotDirectory, file), args);
		return forced ?? baseVerification(args.snapshotDirectory, file) ?? native?.verificationRunner(args) ?? { exitCode: 0, output: '' };
	};
}
