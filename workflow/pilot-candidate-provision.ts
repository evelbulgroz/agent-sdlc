import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PILOT_FILE_LIMIT } from '../execution/pilot-fixture-tools.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { preparePilotActivation } from './pilot-activation.ts';
import { createPilotHostGit, readPilotCandidateTree } from './pilot-candidate-tree.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

type Activation = Parameters<typeof preparePilotActivation>[0];
type Provisioned = {
	candidates: Record<'api' | 'codex', string>;
	policyPath: string;
	scratchDir: string;
	gitCli: Activation['gitCli'];
	readBaseFile(file: string): Buffer;
	withVerificationTree<T>(taskId: string, replacements: Readonly<Record<string, string>>, verify: (dir: string) => Promise<T>): Promise<T>;
};

/** Provision two metadata-free candidates and a separate policy file; never dispatch provider work. */
export async function withApprovedPilotCandidates<T>({
	input, approvedHash, snapshots, rootDir, now,
}: {
	input: unknown;
	approvedHash: string;
	snapshots: Record<'api' | 'codex', Activation['snapshot']>;
	rootDir: string;
	now: () => Date;
}, use: (provisioned: Provisioned) => Promise<T>): Promise<T> {
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(input);
	if (approvedHash !== approvalHash) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate provisioning needs the approved grant');
	const { activation, pins } = grant;
	const { planning } = activation;
	if (planning.schemaVersion !== '2.0.0' || planning.tasks.some(task => task.removedPaths.length || task.generatedOutputs.length)) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate provisioning supports replacement-only v2 plans');
	}
	const gitCli = createPilotHostGit(rootDir);
	const manifestHash = sha256(activation);
	const check = (arm: 'api' | 'codex') => {
		const snapshot = snapshots[arm];
		const receipt = preparePilotActivation({ input: activation, approval: { manifestHash, arm, runId: snapshot.runId },
			snapshot, rootDir, gitCli, now: now() });
		if (receipt.baseContext?.inventoryHash !== pins.baseContextHash) {
			throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate inventory differs from the grant');
		}
		return receipt.baseContext;
	};
	const inventory = check('api');
	check('codex');
	const tree = readPilotCandidateTree(gitCli, planning.baseCommitSha);
	const policy = tree.readFile(activation.policy.path);
	const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
	if (digest(policy) !== activation.policy.baseFileSha256 || inventory.files.some(file => {
		const bytes = tree.readFile(file.path);
		return bytes.length !== file.size || digest(bytes) !== file.sha256;
	})) throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot candidate bytes do not match the approved base');

	const scratchDir = fs.mkdtempSync('/tmp/agent-sdlc-candidates-');
	try {
		const candidates = { api: path.join(scratchDir, 'api'), codex: path.join(scratchDir, 'codex') };
		const policyPath = path.join(scratchDir, 'policy.json');
		fs.writeFileSync(policyPath, policy, { flag: 'wx', mode: 0o400 });
		tree.materialize(candidates.api);
		tree.materialize(candidates.codex);
		const requireTime = () => {
			const time = now().getTime();
			if (!Number.isFinite(time) || time >= activation.budget.deadlineAtMs) {
				throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot grant expired during candidate provisioning');
			}
		};
		requireTime();
		const tasks = planning.tasks;
		return await use({
			candidates, policyPath, scratchDir, gitCli, readBaseFile: tree.readFile,
			async withVerificationTree(taskId, replacements, verify) {
				requireTime();
				const stage = tasks.findIndex(task => task.taskId === taskId);
				if (stage < 0) throw new SdlcError('AUTHORIZATION_INVALID', 'Unknown pilot verification stage');
				const editable = new Set(tasks.slice(0, stage + 1).flatMap(task => task.authoredPaths));
				const overlay = new Map(Object.entries(replacements));
				if (overlay.size !== editable.size || [...overlay].some(([file, contents]) =>
					!editable.has(file) || typeof contents !== 'string' || Buffer.byteLength(contents) > PILOT_FILE_LIMIT)) {
					throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot verification snapshot must exactly cover cumulative authored paths');
				}
				const check = fs.mkdtempSync(path.join(scratchDir, 'check-'));
				try {
					const dir = path.join(check, 'tree');
					tree.materialize(dir, overlay);
					requireTime();
					return await verify(dir);
				} finally {
					fs.rmSync(check, { recursive: true, force: true });
				}
			},
		});
	} finally {
		fs.rmSync(scratchDir, { recursive: true, force: true });
	}
}
