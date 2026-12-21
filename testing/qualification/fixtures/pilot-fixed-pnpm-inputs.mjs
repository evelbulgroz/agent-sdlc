import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bindPilotBaseBrief } from '../../../execution/pilot-base-brief.ts';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { pilotActivationRegistration } from '../../../policy/pilot-activation-manifest.ts';
import { inspectPilotBaseContext } from '../../../workflow/pilot-base-context.ts';
import { createPilotHostGit } from '../../../workflow/pilot-candidate-tree.ts';
import { createPilotPnpmPackageRunner } from '../../../workflow/pilot-pnpm-package.ts';
import { preparePilotTaskLaunchGrant } from '../../../workflow/pilot-task-launch.ts';

const digest = value => createHash('sha256').update(value).digest('hex');
const policyPath = '.agents/model-usage-policy.json';
const policy = '{"schemaVersion":"1.0.0"}\n';
const lockfile = "lockfileVersion: '9.0'\nimporters:\n  .: {}\n";
const preflight = `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const git = ref => execFileSync('/usr/bin/git', ['rev-parse', ref], { encoding: 'utf8' }).trim();
const base = git('HEAD^');
assert.deepEqual(process.argv.slice(2), ['--', '--base', base]);
const startedAt = new Date().toISOString();
execFileSync(process.execPath, ['--test', 'src/label.spec.ts', 'src/count.spec.ts'], { stdio: 'inherit' });
writeFileSync(process.env.AGENT_PREFLIGHT_RESULT_FILE, JSON.stringify({
  schemaVersion: 1, status: 'OK', canonical: true, staged: false, exitCode: 0, skippedGates: [],
  base, gitHeadSha: git('HEAD'), startedAt, finishedAt: new Date().toISOString(),
}), { flag: 'wx' });
`;
const verify = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { run } from 'node:test';
assert.equal(fs.existsSync('.git'), false);
assert.equal(fs.existsSync('oracle.txt'), false);
const files = ['src/label.spec.ts', 'src/count.spec.ts'];
const suites = new Map(files.map(file => [file, []]));
const runner = run({ files });
let failed = 0;
runner.on('test:fail', () => { failed++; });
for await (const event of runner) {
  const { type, data } = event;
  if (type !== 'test:pass' || !data.name.includes('fixture')) continue;
  const tests = suites.get(data.file?.replace('/work/', ''));
  tests?.push({ title: data.name, status: 'passed' });
}
const testResults = files.map(file => ({ name: '/work/' + file, assertionResults: suites.get(file) }));
const numPassedTests = testResults.reduce((sum, suite) => sum + suite.assertionResults.length, 0);
assert.equal(failed, 0);
assert.equal(numPassedTests, 2);
const output = process.argv.find(arg => arg.startsWith('--outputFile.json='))?.split('=')[1];
assert.equal(output, '/evidence/package.json');
fs.writeFileSync(output, JSON.stringify({ success: true, numPassedTests, numFailedTests: 0, testResults }));
`;

export async function makeFixedPnpmFixture(t, pnpmRoot, order, prepareNative) {
	const rootDir = fs.mkdtempSync('/tmp/sdlc-prepared-pair-fixture-');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const store = path.join(rootDir, 'store');
	fs.mkdirSync(path.join(store, 'v3', 'files'), { recursive: true });
	const git = (args, input) => execFileSync('/usr/bin/git', args, {
		cwd: rootDir, input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
	}).trim();
	git(['init', '--quiet', '--template=']);
	const blob = (file, bytes) => `100644 blob ${git(['hash-object', '-w', '--stdin'], bytes)}\t${file}\n`;
	const tree = entries => git(['mktree'], entries.join(''));
	const tasks = [
		{ taskId: 'label', caseId: 'AC-01.1', before: 'draft', after: 'checked' },
		{ taskId: 'count', caseId: 'AC-02.1', before: 0, after: 2 },
	].map(({ taskId, caseId, before, after }, index) => {
		const feature = `src/${taskId}.ts`;
		const testFile = `src/${taskId}.spec.ts`;
		const criterionId = caseId.split('.')[0];
		const source = value => `export const actual = ${JSON.stringify(value)};\n`;
		const testSource = (title, value) => `import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n` +
			`import { actual } from './${taskId}.ts';\ntest(${JSON.stringify(title)}, () => assert.equal(actual, ${JSON.stringify(value)}));\n`;
		const baseline = { [feature]: source(before), [testFile]: testSource(`${taskId} fixture baseline`, before) };
		const changes = { [feature]: source(after), [testFile]: testSource(`@ac ${criterionId} @case ${caseId} ${taskId} fixture`, after) };
		const edits = Object.entries(changes).map(([file, content], candidateRevision) => ({
			path: file, expectedFileHash: digest(baseline[file]), candidateRevision, change: { kind: 'replace', content },
		}));
		return { taskId, caseId, criterionId, feature, testFile, baseline, edits, authoredPaths: [feature, testFile],
			dependsOn: index ? ['label'] : [], acceptanceCriteria: [
				`${criterionId}: Given the ${taskId} fixture. Then its public value is ${JSON.stringify(after)}. ` +
				`Cases: ${caseId}: Given the default input. Then ${taskId} returns ${JSON.stringify(after)}.`,
			] };
	});
	const sourceTree = tree(tasks.flatMap(({ baseline }) =>
		Object.entries(baseline).map(([file, body]) => blob(path.basename(file), body))));
	const agentTree = tree([blob(path.basename(policyPath), policy)]);
	const packageName = '@pilot-fixture/prepared-pair';
	const scripts = { test: 'node verify.mjs' };
	const supportFiles = [];
	if (process.env.AGENT_SDLC_FIXTURE_SUPPORT_EXPORT) {
		const scriptName = process.env.AGENT_SDLC_FIXTURE_SUPPORT_PREFLIGHT_SCRIPT ?? '';
		if (!/^(?!test$)[a-z][a-z0-9:-]{0,62}$/u.test(scriptName)) throw new Error('Supply the host fixture preflight script name');
		scripts[scriptName] = 'node preflight-fixture.mjs';
		supportFiles.push(blob('preflight-fixture.mjs', preflight));
	}
	const rootTree = tree([
		`040000 tree ${sourceTree}\tsrc\n`, `040000 tree ${agentTree}\t.agents\n`,
		blob('package.json', JSON.stringify({ name: packageName, private: true, type: 'module', packageManager: 'pnpm@9.15.9',
			scripts })),
		blob('verify.mjs', verify), blob('pnpm-lock.yaml', lockfile), ...supportFiles,
	]);
	const baseCommitSha = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
		`tree ${rootTree}\nauthor Test <test@example.invalid> 1 +0000\ncommitter Test <test@example.invalid> 1 +0000\n\nFresh fixture object\n`);
	fs.writeFileSync(path.join(rootDir, 'oracle.txt'), 'This outside-base file must never be mounted.');
	const obligations = { schemaVersion: '1.0.0', obligations: tasks.map(({ taskId, caseId, criterionId, feature, testFile }) => ({
		obligationId: `${taskId}-value`, ownerTaskId: taskId, caseId, criterionId, layer: 'unit', profileId: 'package-unit',
		testFile, implementationPaths: [feature], caseKey: taskId, observableOutcome: 'Exact public value',
		setupAction: 'Resolve the public value', expectedResult: 'Match the approved value',
	})) };
	const tools = { node: fs.realpathSync(process.execPath), pnpmRoot, store, packagePath: '.', packageName };
	const runner = createPilotPnpmPackageRunner(tools);
	const brief = {
		schemaVersion: '2.0.0', baseCommitSha, approvedSpecHash: sha256('fixture-spec'), taskManifestHash: sha256('fixture-task-manifest'),
		taskPlanHash: sha256('fixture-plan'), obligationsHash: sha256(obligations), goal: 'Update two independent fixture values.',
		tasks: tasks.map(({ taskId, dependsOn, authoredPaths, acceptanceCriteria }) => ({
			taskId, dependsOn, authoredPaths, acceptanceCriteria, removedPaths: [], generatedOutputs: [],
			taskTitle: `Update ${taskId}`, verificationCommand: runner.command, evidenceChecks: [], evidenceObligations: [],
		})),
	};
	const planning = bindPilotBaseBrief(brief, { allowedPackages: ['.'], allowedPathPrefixes: ['src'] });
	const native = await prepareNative?.(rootDir);
	const route = { vendor: 'openai', model: native ? 'gpt-6.2-sol' : 'gpt-fixture', profile: 'agent-sdlc-default' };
	const scopeId = 'offline-prepared-pair';
	const activation = {
		schemaVersion: '1.0.0', planning, readablePaths: tasks.flatMap(task => task.authoredPaths),
		policy: { path: policyPath, baseFileSha256: digest(policy), effectivePolicyHash: sha256('fixture-policy') },
		budget: { scopeId, ceilingMicrousd: 16_000, deadlineAtMs: Date.now() + 180_000, armBudgets: {
			api: { implementationMicrousd: 3000, qaMicrousd: 1000 }, codex: { implementationMicrousd: 10_000, qaMicrousd: 1000 },
		} },
		api: { ...route, runId: '2026-12-20-prepared-api', routeId: 'fixture-api' },
		codex: { ...route, runId: '2026-12-20-prepared-codex', routeId: 'codex', version: native?.pins.version ?? '0.178.0',
			credentialMode: 'process-api-key', executableSha256: native?.pins.binaryHash ?? sha256('fixture-executable'),
			launchConfigHash: native?.launchConfigHash ?? sha256('fixture-launch') },
		reviewRoutes: [{ vendor: 'xai', model: 'fixture-review', phase: 'qa', profile: 'critic-review', routeId: 'fixture-qa' }],
	};
	activation.budget.registrationHash = sha256(pilotActivationRegistration(activation));
	const pins = {
		engineCommit: 'e'.repeat(40), governorCommit: 'f'.repeat(40), codexCompanionSha256: native?.pins.hostHash ?? sha256('fixture-companion'),
		hostVerificationHash: await runner.measure(),
		baseContextHash: inspectPilotBaseContext(rootDir, createPilotHostGit(rootDir), activation).inventoryHash,
	};
	const { grant: input, approvalHash } = preparePilotTaskLaunchGrant({
		kind: 'pilot-task-launch', schemaVersion: '1.0.0', activation, pins, armOrder: order,
		codexTaskReservations: tasks.map(({ taskId }) => ({ taskId, estimatedMicrousd: native ? 5000 : 500 })), acceptEstimatedNotHardBillingCap: true,
	});
	const snapshots = Object.fromEntries(order.map(arm => [arm, {
		runId: activation[arm].runId, runtimeRevision: 0,
		approvedSpecHash: planning.approvedSpecHash, taskManifestHash: planning.taskManifestHash,
	}]));
	return { rootDir, tasks, native, policy: digest(policy), lockfileHash: digest(lockfile), activation, options: {
		input, approvedHash: approvalHash, brief, tools, rootDir, snapshots, obligations, now: () => new Date(),
		signal: AbortSignal.timeout(175_000),
	} };
}
