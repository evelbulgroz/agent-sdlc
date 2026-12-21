import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PILOT_FILE_LIMIT } from '../execution/pilot-fixture-tools.ts';
import { assertToolPathContained } from '../execution/tool-path-guards.ts';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import { HASH_PATTERN } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { runLivePilotTaskPair } from './pilot-live-task-pair.ts';
import type { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

type Grant = ReturnType<typeof preparePilotTaskLaunchGrant>['grant'];
type Report = Awaited<ReturnType<typeof runLivePilotTaskPair>>;
const maxHandoffBytes = 2 * 1024 * 1024;
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const denied = (message: string) => new SdlcError('AUTHORIZATION_INVALID', message);

export function readPilotCandidateSource(root: string, file: string, prefixes: readonly string[]): string {
	const target = assertToolPathContained(root, file, prefixes);
	if (fs.realpathSync(target) !== target) throw denied('Pilot candidate contains a linked path');
	const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > PILOT_FILE_LIMIT) throw denied('Invalid pilot package file');
		const buf = Buffer.alloc(PILOT_FILE_LIMIT + 1);
		const length = fs.readSync(fd, buf);
		if (length !== stat.size) throw denied('Pilot package file size changed');
		return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, length));
	} finally {
		fs.closeSync(fd);
	}
}

export function preparePilotCandidateHandoff(directory: string, hostRoot: string) {
	const check = () => {
		if (!path.isAbsolute(directory) || path.normalize(directory) !== directory || fs.realpathSync(directory) !== directory) {
			throw denied('Pilot handoff requires an explicit canonical directory');
		}
		const stat = fs.lstatSync(directory);
		const host = fs.realpathSync(hostRoot);
		const relative = path.relative(host, directory);
		if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700 ||
			relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
			throw denied('Pilot handoff directory must be operator-owned, private and outside the host checkout');
		}
		for (let ancestor = directory; ; ancestor = path.dirname(ancestor)) {
			if (fs.existsSync(path.join(ancestor, '.git'))) throw denied('Pilot handoff must be outside Git worktrees');
			if (path.dirname(ancestor) === ancestor) break;
		}
		return stat;
	};
	const origin = check();
	return (input: { grant: Grant; approvalHash: string; report: Report; candidates: Record<'api' | 'codex', string> }) => {
		const { grant, approvalHash, report, candidates } = input;
		const { planning } = grant.activation;
		const current = check();
		if (current.dev !== origin.dev || current.ino !== origin.ino || planning.schemaVersion !== '2.0.0' ||
			!HASH_PATTERN.test(report.receiptHash)) throw denied('Pilot handoff destination or receipt changed');
		const authoredPaths = [...new Set(planning.tasks.flatMap(task => task.authoredPaths))].sort();
		let totalBytes = 0;
		const arms = (grant.armOrder ?? ['api', 'codex'] as const).flatMap(arm => {
			const reviewed = report.arms[arm]?.review;
			if (reviewed?.status !== 'PASS') return [];
			const scoped = createHash('sha256');
			const files = authoredPaths.map(file => {
				const content = readPilotCandidateSource(candidates[arm], file, planning.allowedPathPrefixes);
				totalBytes += Buffer.byteLength(content);
				if (totalBytes > maxHandoffBytes) throw denied('Pilot candidate handoff exceeds its local size limit');
				assertAuthoritativeInputSafe(content, 'Pilot candidate handoff');
				scoped.update(`${file}\0${digest(content)}\n`);
				return { path: file, content };
			});
			if (scoped.digest('hex') !== reviewed.candidateDigest) throw denied('Pilot handoff bytes differ from the QA candidate');
			return [{ arm, runId: grant.activation[arm].runId, candidateDigest: reviewed.candidateDigest, files }];
		});
		if (!arms.length) return null;
		const payload = `${JSON.stringify({
			kind: 'pilot-candidate-handoff', schemaVersion: '1.0.0', receiptHash: report.receiptHash, approvalHash,
			baseCommitSha: planning.baseCommitSha, engineRevision: grant.pins.engineCommit, governorRevision: grant.pins.governorCommit, arms,
		})}\n`;
		if (Buffer.byteLength(payload) > maxHandoffBytes) throw denied('Pilot candidate handoff exceeds its local size limit');
		const bundleHash = digest(payload);
		const output = path.join(directory, `${bundleHash}.json`);
		const temp = fs.mkdtempSync(path.join(directory, '.capture-'));
		const staging = path.join(temp, 'bundle.json');
		try {
			fs.writeFileSync(staging, payload, { flag: 'wx', mode: 0o600 });
			fs.linkSync(staging, output);
		} finally {
			fs.rmSync(staging, { force: true });
			fs.rmdirSync(temp);
		}
		return bundleHash;
	};
}
