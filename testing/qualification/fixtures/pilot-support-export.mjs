import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function exportSyntheticSupportCase({ name, fixture, report, artifactDir, handoffDirectory }) {
	const destination = process.env.AGENT_SDLC_FIXTURE_SUPPORT_EXPORT;
	if (!destination) return;
	assert.equal(fs.realpathSync(destination), destination);
	const stat = fs.statSync(destination);
	assert.ok(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700);
	const root = path.join(destination, name);
	fs.mkdirSync(root, { mode: 0o700 });
	const write = (file, content) => fs.writeFileSync(path.join(root, file), content, { mode: 0o600, flag: 'wx' });
	const { activation, options, lockfileHash, rootDir } = fixture;
	const { pins, armOrder } = options.input;
	const { receiptHash, executionProvenanceHash, candidateHandoff } = report;
	const handoffHash = candidateHandoff.bundleHash ?? null;
	write('receipt.json', fs.readFileSync(path.join(artifactDir, `${receiptHash}.json`)));
	write('execution.json', fs.readFileSync(path.join(artifactDir, `${executionProvenanceHash}.json`)));
	for (const [arm, hash] of Object.entries(report.planFreezeReceipts)) {
		write(`${arm}-plan-freeze.json`, fs.readFileSync(path.join(artifactDir, `${hash}.json`)));
	}
	for (const [arm, hash] of Object.entries(report.packageIsolationReceipts)) {
		write(`${arm}-package-isolation.json`, fs.readFileSync(path.join(artifactDir, `${hash}.json`)));
	}
	for (const [arm, hash] of Object.entries(report.implementationIsolationReceipts)) {
		write(`${arm}-implementation-isolation.json`, fs.readFileSync(path.join(artifactDir, `${hash}.json`)));
	}
	if (handoffHash) {
		write('handoff.json', fs.readFileSync(path.join(handoffDirectory, `${handoffHash}.json`)));
		write('base.pack', execFileSync('/usr/bin/git', ['pack-objects', '--stdout', '--revs'], {
			cwd: rootDir, input: `${activation.planning.baseCommitSha}\n`, maxBuffer: 128 * 1024,
			env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
		}));
	}
	write('fixture-pins.json', JSON.stringify({
		receiptHash, executionProvenanceHash, handoffHash,
		preregistration: { activationManifest: activation, comparison: {
			pairId: name, armOrder, lockfileHash, approvedGrantHash: options.approvedHash,
			engineRevision: pins.engineCommit, governorRevision: pins.governorCommit,
		} },
	}));
}
