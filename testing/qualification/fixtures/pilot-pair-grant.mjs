import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { pilotActivationRegistration } from '../../../policy/pilot-activation-manifest.ts';
import { inspectPilotBaseContext } from '../../../workflow/pilot-base-context.ts';
import { preparePilotTaskLaunchGrant } from '../../../workflow/pilot-task-launch.ts';

const engineRoot = fileURLToPath(new URL('../../../', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const git = (command, args, options) => execFileSync(command, args, { ...options, env: {} });

async function fileDigest(file) {
	const hash = createHash('sha256');
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

export function offlinePairGrant({
	approvedBase, pins, governorRoot, tasks, arms, scopeId, member, qa, effectivePolicyHash, deadlineAtMs,
}) {
	const { planning, rootDir, policyPath } = approvedBase;
	const readablePaths = tasks[0].readablePaths.toSorted();
	assert.deepEqual(tasks.map(task => ({
		taskId: task.taskId, dependsOn: task.dependsOn, authoredPaths: task.authoredPaths,
		removedPaths: task.removedPaths ?? [], generatedOutputs: task.generatedOutputs ?? [],
	})), planning.tasks);
	for (const task of tasks) {
		assert.deepEqual(task.readablePaths.toSorted(), readablePaths);
		assert.deepEqual(task.allowedPathPrefixes, planning.allowedPathPrefixes);
	}
	const base = inspectPilotBaseContext(rootDir, git, { planning, readablePaths });
	for (const workspace of Object.values(arms)) {
		for (const { path: file, sha256: expectedHash } of base.files) {
			assert.equal(digest(fs.readFileSync(path.join(workspace, file))), expectedHash);
		}
	}
	const basePolicy = git('git', ['--no-replace-objects', 'show', `${planning.baseCommitSha}:${policyPath}`],
		{ cwd: rootDir, timeout: 10_000 });
	const route = arm => {
		const { runId, routeId, profile } = member(arm);
		return { runId, routeId, profile, model: 'gpt-6.2-sol', vendor: 'openai' };
	};
	const launchConfigHash = sha256(['offline-pair', pins.version, pins.binaryHash, pins.hostHash,
		digest(fs.readFileSync(new URL('./pilot-tool-parity-owner.mjs', import.meta.url))),
		digest(fs.readFileSync(path.join(governorRoot, 'adapters/pilot-task-sandbox.ts')))]);
	const activation = {
		schemaVersion: '1.0.0', planning, readablePaths, reviewRoutes: [qa],
		policy: { path: policyPath, baseFileSha256: digest(basePolicy), effectivePolicyHash },
		budget: { scopeId, deadlineAtMs, ceilingMicrousd: 5_000_000 },
		api: route('api'),
		codex: { ...route('codex'), credentialMode: 'process-api-key', version: pins.version,
			executableSha256: pins.binaryHash, launchConfigHash },
	};
	activation.budget.registrationHash = sha256(pilotActivationRegistration(activation));
	const measure = async () => {
		const head = cwd => git('git', ['--no-replace-objects', 'rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
		const [codexExecutableSha256, codexCompanionSha256] = await Promise.all([fileDigest(pins.binary), fileDigest(pins.codeModeHost)]);
		return {
			engineCommit: head(engineRoot), governorCommit: head(governorRoot), codexExecutableSha256, codexCompanionSha256,
			codexLaunchConfigHash: launchConfigHash, effectivePolicyHash,
		};
	};
	return {
		activation, rootDir, gitCli: git, measure,
		snapshots: Object.fromEntries(['api', 'codex'].map(arm => [arm, {
			runId: activation[arm].runId, runtimeRevision: 0,
			approvedSpecHash: planning.approvedSpecHash, taskManifestHash: planning.taskManifestHash,
		}])),
		async grant() {
			const { engineCommit, governorCommit, codexCompanionSha256 } = await measure();
			return preparePilotTaskLaunchGrant({
				kind: 'pilot-task-launch', schemaVersion: '1.0.0', activation, acceptEstimatedNotHardBillingCap: true,
				pins: { engineCommit, governorCommit, baseContextHash: base.inventoryHash, codexCompanionSha256 },
			});
		},
	};
}
