import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ModelUsageLedger } from '@evelbulgroz/model-usage-govenor/ledger';
import { sha256 } from '../policy/contracts/primitives.ts';
import { pilotActivationRegistration } from '../policy/pilot-activation-manifest.ts';
import { inspectPilotBaseContext } from './pilot-base-context.ts';
import { preparePilotCandidateHandoff } from './pilot-candidate-handoff.ts';
import { withApprovedPilotCandidates } from './pilot-candidate-provision.ts';
import { createPilotHostGit } from './pilot-candidate-tree.ts';
import { authenticatePilotTaskGrant } from './pilot-operator-authorization.ts';
import { runProvisionedPilotTaskPair } from './pilot-provisioned-pair.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

const source = 'export const original = true;\r\n';
const policyBytes = '{"schemaVersion":"1.0.0"}\n';
const now = new Date('2026-12-20T12:00:00Z');
const hash = value => value.repeat(64);

test('candidate handoff preserves exact QA-passed bytes outside scratch and rejects drift', async t => {
	const options = fixture(t);
	const handoffDir = fs.mkdtempSync('/tmp/sdlc-handoff-test-');
	t.after(() => fs.rmSync(handoffDir, { recursive: true, force: true }));
	assert.throws(() => preparePilotCandidateHandoff(options.rootDir, options.rootDir), /outside the host checkout/);
	const capture = preparePilotCandidateHandoff(handoffDir, options.rootDir);
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(options.input);
	const content = 'export const value = "e\u0301";\r\n';
	const bytesHash = createHash('sha256').update(content).digest('hex');
	const candidateDigest = createHash('sha256').update(`pkg/feature.ts\0${bytesHash}\n`).digest('hex');
	const report = { receiptHash: hash('a'), arms: { api: { review: { status: 'PASS', candidateDigest } } } };
	const bundleHash = await withApprovedPilotCandidates(options, ({ candidates }) => {
		assert.equal(capture({ grant, approvalHash, candidates, report: { ...report, arms: {} } }), null);
		assert.throws(() => capture({ grant, approvalHash, candidates, report }), /differ from the QA candidate/);
		assert.deepEqual(fs.readdirSync(handoffDir), []);
		fs.writeFileSync(path.join(candidates.api, 'pkg/feature.ts'), content);
		return capture({ grant, approvalHash, candidates, report });
	});
	assert.deepEqual(fs.readdirSync(handoffDir), [`${bundleHash}.json`]);
	const bytes = fs.readFileSync(path.join(handoffDir, `${bundleHash}.json`));
	assert.equal(createHash('sha256').update(bytes).digest('hex'), bundleHash);
	assert.deepEqual(JSON.parse(bytes).arms, [{
		arm: 'api', runId: grant.activation.api.runId, candidateDigest, files: [{ path: 'pkg/feature.ts', content }],
	}]);
});

function fixture(t, linkTarget = '../.agents') {
	const rootDir = fs.mkdtempSync('/tmp/sdlc-pilot-provision-test-');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const git = (args, input) => execFileSync('/usr/bin/git', args, {
		cwd: rootDir, input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
	}).trim();
	git(['init', '--quiet', '--template=']);
	const blob = (file, bytes, mode = '100644') => `${mode} blob ${git(['hash-object', '-w', '--stdin'], bytes)}\t${file}\n`;
	const tree = entries => git(['mktree'], entries.join(''));
	const app = tree([blob('feature.ts', source), blob('run.sh', '#!/bin/sh\nexit 0\n', '100755'),
		blob('config-link', linkTarget, '120000')]);
	const agents = tree([blob('model-usage-policy.json', policyBytes)]);
	const root = tree([`040000 tree ${app}\tpkg\n`, `040000 tree ${agents}\t.agents\n`,
		blob('.gitattributes', 'pkg/feature.ts export-ignore text eol=lf\n')]);
	const baseCommitSha = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
		`tree ${root}\nauthor Test <test@example.invalid> 1 +0000\ncommitter Test <test@example.invalid> 1 +0000\n\nFixture object\n`);
	fs.mkdirSync(path.join(rootDir, 'pkg'));
	fs.writeFileSync(path.join(rootDir, 'pkg', 'feature.ts'), 'unapproved working tree\n');
	fs.writeFileSync(path.join(rootDir, 'oracle.txt'), 'not in the pinned base\n');
	const route = { profile: 'implementer', model: 'gpt-fixture', vendor: 'openai' };
	const obligations = { schemaVersion: '1.0.0', obligations: [{
		obligationId: 'approved-obligation', criterionId: 'AC-01', caseId: 'AC-01.1', ownerTaskId: 'approved-stage',
		layer: 'unit', profileId: 'package-unit', testFile: 'pkg/feature.ts', implementationPaths: ['pkg/feature.ts'],
		caseKey: 'fixture', observableOutcome: 'Observable result', setupAction: 'Arrange the case', expectedResult: 'Check the outcome',
	}] };
	const planning = {
		schemaVersion: '2.0.0', baseCommitSha, approvedSpecHash: hash('1'), taskManifestHash: hash('2'),
		obligationsHash: sha256(obligations), expectedTaskPlanHash: hash('4'), expectedBaseBriefHash: hash('5'),
		allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'],
		tasks: [
			{ taskId: 'approved-stage', dependsOn: [], authoredPaths: ['pkg/feature.ts'], removedPaths: [], generatedOutputs: [] },
			{ taskId: 'followup', dependsOn: ['approved-stage'], authoredPaths: ['pkg/feature.ts'], removedPaths: [], generatedOutputs: [] },
		],
	};
	const draft = {
		schemaVersion: '1.0.0', planning, readablePaths: ['pkg/feature.ts'],
		policy: { path: '.agents/model-usage-policy.json', baseFileSha256: createHash('sha256').update(policyBytes).digest('hex'),
			effectivePolicyHash: hash('6') },
		budget: { scopeId: 'offline-provision', deadlineAtMs: now.getTime() + 10_000, ceilingMicrousd: 50_000 },
		api: { ...route, runId: '2026-12-20-provision-api', routeId: 'quality-api' },
		codex: { ...route, runId: '2026-12-20-provision-codex', routeId: 'codex', credentialMode: 'process-api-key',
			version: '0.178.0', executableSha256: hash('7'), launchConfigHash: hash('8') },
		reviewRoutes: [{ routeId: 'quality-review', phase: 'qa', profile: 'critic-review', model: 'fixture-review', vendor: 'xai' }],
	};
	const activation = { ...draft, budget: { ...draft.budget, registrationHash: sha256(pilotActivationRegistration(draft)) } };
	const { inventoryHash } = inspectPilotBaseContext(rootDir, createPilotHostGit(rootDir), activation);
	const input = {
		kind: 'pilot-task-launch', schemaVersion: '1.0.0', activation, acceptEstimatedNotHardBillingCap: true,
		pins: { baseContextHash: inventoryHash, engineCommit: 'e'.repeat(40), governorCommit: 'f'.repeat(40), codexCompanionSha256: hash('9') },
	};
	const snapshots = Object.fromEntries(['api', 'codex'].map(arm => [arm, {
		runId: activation[arm].runId, runtimeRevision: 7, approvedSpecHash: planning.approvedSpecHash, taskManifestHash: planning.taskManifestHash,
	}]));
	return { input, obligations, approvedHash: preparePilotTaskLaunchGrant(input).approvalHash, rootDir, snapshots, now: () => now };
}

function signedFixture(t) {
	const { input, rootDir } = fixture(t);
	const { activation } = input;
	const phase = { implementationMicrousd: 10_000, qaMicrousd: 2000 };
	activation.budget.armBudgets = { api: { ...phase }, codex: { ...phase } };
	activation.budget.registrationHash = sha256(pilotActivationRegistration(activation));
	input.pins.hostVerificationHash = hash('a');
	input.armOrder = ['api', 'codex'];
	input.codexTaskReservations = activation.planning.tasks.map(({ taskId }) => ({ taskId, estimatedMicrousd: 5000 }));
	const keys = generateKeyPairSync('ed25519');
	const signatureFor = (grant, domain = 'agent-sdlc/pilot-task-approval/v1') => {
		const { approvalHash } = preparePilotTaskLaunchGrant(grant);
		return sign(null, Buffer.from(`${domain}\n${approvalHash}\n`, 'ascii'), keys.privateKey).toString('hex');
	};
	return { input, rootDir, ...keys, signatureFor, signature: signatureFor(input) };
}

test('a signed task grant binds a one-shot governor scope and distinct QA and implementation ceilings', t => {
	const { input, signature, publicKey, rootDir } = signedFixture(t);
	const prepared = authenticatePilotTaskGrant(input, signature, publicKey, now.getTime());
	assert.equal(prepared.approvalHash, preparePilotTaskLaunchGrant(input).approvalHash);
	const registration = pilotActivationRegistration(prepared.grant.activation);
	const makeLedger = () => ModelUsageLedger.forPilot({ stateRoot: path.join(rootDir, 'authorization-ledger'), now: () => now });
	const ledger = makeLedger();
	const registrationHash = ledger.register(registration, { requireFresh: true });
	assert.equal(registrationHash, input.activation.budget.registrationHash);
	assert.throws(() => makeLedger().register(registration, { requireFresh: true }), { code: 'ERR_OPERATION_IN_PROGRESS' });
	const member = registration.members.find(row => row.runId === input.activation.api.runId && row.phase === 'qa');
	assert.ok(member);
	const request = {
		...member, registrationHash, operationId: 'approved-qa', inputHash: hash('b'),
		deadlineAtMs: registration.deadlineAtMs, estimatedMicrousd: 2001,
	};
	assert.throws(() => ledger.reserve(registration.scopeId, request), { code: 'ERR_BUDGET_RESERVATION_DENIED' });
	assert.deepEqual(ledger.inspect(registration.scopeId).attempts, []);
	assert.ok(ledger.reserve(registration.scopeId, { ...request, estimatedMicrousd: 2000 }).attemptId);
});

test('rejects missing or untrusted signatures, and cannot use a digest or another protocol as approval', t => {
	const { input, publicKey, privateKey, signature, signatureFor } = signedFixture(t);
	const { approvalHash } = preparePilotTaskLaunchGrant(input);
	const wrongKey = generateKeyPairSync('ed25519').publicKey;
	for (const [proof, key] of [
		[null, publicKey], ['', publicKey], [approvalHash, publicKey], [`${signature}\n`, publicKey],
		[signatureFor(input, 'identity-smoke'), publicKey], [signature, wrongKey], [signature, privateKey],
		[signature, generateKeyPairSync('x25519').publicKey], [signature, undefined],
	]) {
		assert.throws(() => authenticatePilotTaskGrant(input, proof, key, now.getTime()), { code: 'AUTHORIZATION_INVALID' });
	}
});

test('rejects changed signed terms, incomplete grants, and expiration at the exact deadline', t => {
	const { input, publicKey, signature, signatureFor } = signedFixture(t);
	const altered = structuredClone(input);
	altered.activation.budget.armBudgets.api.qaMicrousd++;
	altered.activation.budget.registrationHash = sha256(pilotActivationRegistration(altered.activation));
	for (const changed of [
		altered, { ...input, armOrder: ['codex', 'api'] },
		{ ...input, pins: { ...input.pins, governorCommit: '1'.repeat(40) } },
	]) {
		assert.throws(() => authenticatePilotTaskGrant(changed, signature, publicKey, now.getTime()), /exact task grant/);
	}
	const incomplete = { ...input, codexTaskReservations: undefined };
	assert.throws(() => authenticatePilotTaskGrant(incomplete, signatureFor(incomplete), publicKey, now.getTime()), /phase reservations/);
	const deadline = input.activation.budget.deadlineAtMs;
	assert.ok(authenticatePilotTaskGrant(input, signature, publicKey, deadline - 1));
	for (const clock of [deadline, deadline + 1, NaN]) {
		assert.throws(() => authenticatePilotTaskGrant(input, signature, publicKey, clock), /expired or the clock is invalid/);
	}
});

test('provisions byte-exact, independent base-only candidates and separates the pinned policy', async t => {
	const opts = fixture(t);
	let scratch;
	await withApprovedPilotCandidates(opts, async ({ candidates, policyPath, scratchDir, withVerificationTree }) => {
		scratch = scratchDir;
		assert.equal(fs.statSync(scratchDir).mode & 0o777, 0o700);
		assert.equal(fs.readFileSync(policyPath, 'utf8'), policyBytes);
		for (const candidate of Object.values(candidates)) {
			assert.equal(fs.existsSync(path.join(candidate, '.git')), false);
			assert.equal(fs.existsSync(path.join(candidate, 'oracle.txt')), false);
			assert.equal(fs.readFileSync(path.join(candidate, 'pkg/feature.ts'), 'utf8'), source);
			assert.equal(fs.statSync(path.join(candidate, 'pkg/run.sh')).mode & 0o100, 0o100);
			assert.equal(fs.readlinkSync(path.join(candidate, 'pkg/config-link')), '../.agents');
		}
		fs.writeFileSync(path.join(candidates.api, 'pkg/feature.ts'), 'api-only edit\n');
		fs.writeFileSync(path.join(candidates.api, '.agents/model-usage-policy.json'), 'candidate-only edit\n');
		assert.equal(fs.readFileSync(path.join(candidates.codex, 'pkg/feature.ts'), 'utf8'), source);
		assert.equal(fs.readFileSync(policyPath, 'utf8'), policyBytes);
		let checkDir;
		await withVerificationTree('approved-stage', { 'pkg/feature.ts': 'checked edit\n' }, async dir => {
			checkDir = dir;
			assert.equal(fs.readFileSync(path.join(dir, 'pkg/feature.ts'), 'utf8'), 'checked edit\n');
			assert.equal(fs.readFileSync(path.join(dir, '.agents/model-usage-policy.json'), 'utf8'), policyBytes);
			fs.writeFileSync(path.join(dir, 'pkg/feature.ts'), 'test side effect\n');
		});
		assert.equal(fs.existsSync(checkDir), false);
		assert.equal(fs.readFileSync(path.join(candidates.api, 'pkg/feature.ts'), 'utf8'), 'api-only edit\n');
		for (const replacements of [{}, { 'pkg/feature.ts': 'ok', '.agents/model-usage-policy.json': 'unapproved' }]) {
			await assert.rejects(withVerificationTree('approved-stage', replacements, () => assert.fail('invalid snapshot ran')),
				/exactly cover cumulative authored paths/);
		}
	});
	assert.equal(fs.existsSync(scratch), false);
	assert.equal(fs.readFileSync(path.join(opts.rootDir, 'pkg/feature.ts'), 'utf8'), 'unapproved working tree\n');
});

test('refuses missing approval, a different arm, inventory drift, expiry and escaping links before handing out candidates', async t => {
	const opts = fixture(t);
	const use = () => assert.fail('denied candidate was provisioned');
	const stale = { ...opts.input, pins: { ...opts.input.pins, baseContextHash: hash('a') } };
	let ticks = 0;
	for (const [changes, error] of [
		[{ approvedHash: '' }, /approved grant/],
		[{ snapshots: { ...opts.snapshots, codex: opts.snapshots.api } }, /approved arm/],
		[{ input: stale, approvedHash: preparePilotTaskLaunchGrant(stale).approvalHash }, /inventory differs/],
		[{ now: () => ++ticks === 3 ? new Date(opts.input.activation.budget.deadlineAtMs) : now }, /expired during candidate provisioning/],
	]) {
		await assert.rejects(withApprovedPilotCandidates({ ...opts, ...changes }, use), error);
	}
	await assert.rejects(withApprovedPilotCandidates(fixture(t, '../../outside'), use), /contained base file or directory/);
});

test('discards temporary candidates when the trusted consumer fails', async t => {
	let scratch;
	await assert.rejects(withApprovedPilotCandidates(fixture(t), async ({ scratchDir }) => {
		scratch = scratchDir;
		throw new Error('test consumer failed');
	}), /test consumer failed/);
	assert.equal(fs.existsSync(scratch), false);
});

test('the provisioned pair hands actual base candidates to trusted setup only after approval', async t => {
	const opts = fixture(t);
	const input = { ...opts.input, codexTaskReservations: [
		{ taskId: 'approved-stage', estimatedMicrousd: 2500 }, { taskId: 'followup', estimatedMicrousd: 2500 },
	] };
	const approvedHash = preparePilotTaskLaunchGrant(input).approvalHash;
	const signal = new AbortController().signal;
	await assert.rejects(runProvisionedPilotTaskPair({
		...opts, input, approvedHash, signal, obligations: { ...opts.obligations, obligations: [] },
		createRuntime() { assert.fail('invalid obligations reached runtime setup'); },
	}), /approved reservations and obligations/);
	let scratch;
	await assert.rejects(runProvisionedPilotTaskPair({
		...opts, input, approvedHash, signal,
		async createRuntime({ scratchDir, candidates, policyPath }) {
			scratch = scratchDir;
			assert.equal(fs.readFileSync(path.join(candidates.api, 'pkg/feature.ts'), 'utf8'), source);
			assert.equal(fs.readFileSync(path.join(candidates.codex, 'pkg/feature.ts'), 'utf8'), source);
			assert.equal(fs.readFileSync(policyPath, 'utf8'), policyBytes);
			throw new Error('test stopped before owner binding');
		},
	}), /stopped before owner binding/);
	assert.equal(fs.existsSync(scratch), false);
});
