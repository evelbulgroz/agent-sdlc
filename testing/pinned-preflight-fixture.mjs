import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commandBindingHash, commandScope, recordPins } from '../host/command-evidence.ts';
import { sha256 } from '../policy/contracts.ts';
import { evaluateCanaryQualificationEvidence } from '../policy/reliability/canary.ts';
import { readRuntimeEvidence } from '../policy/reliability/run-evidence.ts';
import { createPinnedLinuxRunners } from '../workflow/pinned-linux-runners.ts';

export const citedCandidateTest =
	"import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n" +
	"test('task value @ac AC-01 @case AC-01.1', () => { assert.equal(true, true); });\n" +
	"test('slice value @ac AC-01 @case AC-01.2', () => { assert.equal(true, true); });\n";

export const nativePnpm = process.env.SDLC_TEST_PNPM_DISTRIBUTION;
export const preflightCases = ['pass', 'failed', 'empty', 'mutated', 'runner-error', 'lost', 'canonical-fail', 'unapproved', 'reported',
	'native', 'native-codex', 'native-codex-qa', 'native-codex-recovery'];
export const nativeCandidateTest = citedCandidateTest.replaceAll('assert.equal(true, true)', 'assert.equal(graphCandidate, true)')
	+ "import { graphCandidate } from './new/value.ts';\n";

export function useWallClock(input) {
	const assess = input.assess;
	input.now = new Date();
	input.assess = request => ({ ...assess(request), existingRunDeadlineAtMs: input.now.getTime() + 60_000 });
}

export function bindQualityFixture(input) {
	const { qualityPolicy, adapterBindings, evidenceObligations } = input.plan;
	input.approval.qualityPlan = { qualityPolicy, adapterBindings, evidenceObligations };
}

export function prepareNativeBase(rootDir) {
	fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ scripts: { 'test:unit': 'node --test src/a.spec.mjs' } }));
	fs.writeFileSync(path.join(rootDir, 'src/run.mjs'), `
		import { spawnSync } from 'node:child_process';
		import { writeFileSync } from 'node:fs';
		const result = spawnSync(process.execPath, ['--test', 'a.spec.mjs'], { stdio: 'ignore' });
		if (result.status !== 0) process.exit(1);
		writeFileSync(process.argv[2], '<testsuite>' +
			'<testcase file="src/a.spec.mjs" name="@ac AC-01 @case AC-01.1"/>' +
			'<testcase file="src/a.spec.mjs" name="@ac AC-01 @case AC-01.2"/></testsuite>');
	`);
}

export function bindNativeEvidence(input) {
	const [adapter] = input.plan.adapterBindings;
	adapter.argv = [adapter.executable.path, 'run.mjs', '{reportPath}'];
	adapter.pins = recordPins(input.rootDir, 'src', [{ file: 'run.mjs' }]);
	adapter.commandSha256 = commandBindingHash(adapter.argv, adapter.executable.sha256, adapter.pins, [], commandScope(adapter));
	for (const obligation of input.plan.evidenceObligations) obligation.adapterBindingHash = sha256(adapter);
	return input;
}

export async function assertNativeNamedCheck({ url, token, revision }) {
	const response = await fetch(url, {
		method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
		body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
			params: { name: 'run_check', arguments: { checkId: 'unit', expectedRevision: revision } } }),
	});
	const result = JSON.parse((await response.json()).result.content[0].text);
	assert.equal(result.exitCode, 0, JSON.stringify(result));
	assert.match(result.output, /task value/);
}

export function pinnedPreflightFixture(input, file, scenario) {
	const profilePath = path.join(input.rootDir, '.agents/sdlc-host.json');
	const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	const argv = input.plan.tasks[0].verificationCommand;
	if (scenario !== 'unapproved') profile.verify.argv = argv;
	if (scenario === 'reported') Object.assign(profile.verify, { coverage: { mode: 'reported' }, resultPath: 'result.json' });
	fs.writeFileSync(profilePath, JSON.stringify(profile));
	const denied = ['unapproved', 'reported'].includes(scenario);
	const governedQa = scenario === 'native-codex-qa';
	const native = scenario.startsWith('native') ? createPinnedLinuxRunners({ pnpmDirectory: nativePnpm }) : null;
	const pass = scenario === 'pass' || Boolean(native);
	const canonicalFail = scenario === 'canonical-fail';
	const attempts = denied ? 0 : pass || canonicalFail ? 2 : 1;
	let calls = 0;
	return {
		native,
		state: denied ? 'REVIEWING_QA' : pass ? 'READY_FOR_GIT_APPROVAL' : 'VERIFYING_PREFLIGHT',
		reason: pass ? 'GIT_APPROVAL' : 'HALTED',
		error: denied ? { code: 'OPERATION_NOT_PERMITTED' } : scenario === 'lost' ? /injected preflight loss/ : null,
		boundary(name) {
			if (scenario === 'lost' && name === 'pinned-preflight-command-returned') throw new Error('injected preflight loss');
		},
		async runner(check) {
			calls++;
			assert.deepEqual(check.argv, argv);
			assert.equal(check.readOnlySource, true);
			assert.equal(check.signal.aborted, false);
			assert.equal(check.maxOutputBytes, native ? 4096 : 512);
			assert.ok(check.timeoutMs > 0 && check.timeoutMs <= 30_000);
			assert.equal(fs.existsSync(path.join(check.snapshotDirectory, '.git')), false);
			assert.equal(fs.readFileSync(path.join(check.snapshotDirectory, file), 'utf8'), 'export const graphCandidate = true;\n');
			assert.equal(fs.readFileSync(path.join(check.snapshotDirectory, 'src/a.spec.mjs'), 'utf8'),
				native ? nativeCandidateTest : citedCandidateTest);
			if (native) return native.preflightRunner(check);
			if (scenario === 'mutated') fs.writeFileSync(path.join(check.snapshotDirectory, file), 'changed');
			if (scenario === 'runner-error') throw new Error('fixture runner timed out');
			if (canonicalFail && calls > 1) return { exitCode: 1, output: 'canonical failed' };
			return scenario === 'empty' ? {} : { exitCode: scenario === 'failed' ? 1 : 0, output: '' };
		},
		async assertReopen(runtime, store, state) {
			const events = store.listEvents(state.runId);
			const admissions = events.filter(event => event.payload.kind === 'pinned-preflight-admission');
			const outcomes = events.filter(event => event.payload.kind === 'pinned-preflight-qualification');
			assert.equal(admissions.length, denied ? 0 : 1);
			assert.equal(outcomes.length, denied || scenario === 'lost' ? 0 : 1);
			const [outcome] = outcomes;
			const [admission] = admissions;
			if (admission) {
				const reservation = store.quality.getBudget(state.runId).reservations
					.find(item => `${item.operationId}-admission` === admission.causalId);
				assert.equal(reservation.status, scenario === 'lost' ? 'reserved' :
					pass || canonicalFail || scenario === 'failed' ? 'consumed' : 'interrupted');
			}
			if (outcome) {
				assert.equal(outcome.payload.status, pass || canonicalFail ? 'PASS' : 'FAIL');
				assert.equal(outcome.payload.synthetic, !governedQa);
				if (governedQa) assert.match(outcome.payload.governorProofHash, /^[a-f0-9]{64}$/u);
				assert.equal(outcome.payload.qualityCheckpointTreeSha, state.targetTreeSha);
			}
			const canonical = events.filter(event => event.payload.kind === 'pinned-canonical-preflight' &&
				event.eventType === 'TOOL_EXECUTION_COMPLETED');
			if (pass) {
				assert.match(state.preflightBindingArtifact, /^[a-f0-9]{64}$/u);
				const binding = runtime.artifactStore.readJson(state.preflightBindingArtifact);
				assert.equal(binding.canonical, true);
				assert.equal(binding.status, 'OK');
				assert.equal(binding.targetTreeSha, state.targetTreeSha);
				assert.equal(binding.command, argv.join(' '));
				const [bound] = events.filter(event => event.eventType === 'VERIFICATION_PASSED' &&
					event.payload.kind === 'pinned-canonical-preflight');
				assert.equal(bound.payload.artifact, state.preflightBindingArtifact);
				const [finalReview] = events.filter(event => event.payload.kind === 'pinned-final-review-outcome');
				assert.equal(finalReview.payload.status, 'PASS');
				assert.equal(finalReview.payload.artifact, state.preflightBindingArtifact);
				assert.equal(finalReview.payload.targetTreeSha, state.targetTreeSha);
				assert.equal(store.listCriticReviews(state.runId).filter(review => review.phase === 'qa').length, 2);
				assert.equal(store.getGitCommit(state.runId), null);
				const [segment] = events.filter(event => event.payload.kind === 'registered-segment-verification-input');
				const operation = store.getModelOperation(segment.payload.operationId);
				assert.equal(operation.roleId, 'implementer');
				assert.equal(operation.status, 'succeeded');
				assert.equal(operation.synthetic, !scenario.includes('codex'));
				assert.equal(state.modelOperations.includes(segment.payload.operationId), true);
				const reconciliation = store.getLatestReconciliation(state.runId);
				assert.equal(reconciliation.status, 'RECONCILIATION_COMPLETED');
				assert.equal(reconciliation.reconciledTreeSha, state.targetTreeSha);
				const [verification] = store.listDiagnostics(state.runId, 'reliability.verification-attempt');
				assert.equal(verification.payload.phase, 'post-implementation');
				assert.equal(verification.payload.status, 'passed');
				assert.equal(verification.payload.exitCode, 0);
				assert.equal(store.reconcile(state.runId).state.state, 'READY_FOR_GIT_APPROVAL');
				const evidence = readRuntimeEvidence(store.databasePath, store.database);
				const qualification = evaluateCanaryQualificationEvidence({
					evidence, currentBaseCommitSha: evidence.authorization.baseCommitSha,
					bindings: {
						repositoryId: state.runId, workflowHash: state.workflowHash, boundedPlanningHash: state.workflowHash,
						implementerRoleHash: state.roleHash, modelPolicyHash: state.promptPolicyHash,
					},
				});
				assert.equal(qualification.failureCategories.includes('SCOPE_EXPANSION'), false);
				assert.equal(qualification.failureCategories.includes('VERIFICATION_FAILURE'), false);
				if (scenario.includes('codex')) {
					assert.deepEqual(qualification.failureCategories, []);
					assert.equal(qualification.status, 'PASSED');
				} else assert.equal(qualification.inconclusiveCause, 'HOSTED_IMPLEMENTER_EVIDENCE_MISSING');
			} else assert.equal(state.preflightBindingArtifact ?? null, null);
			if (canonicalFail) {
				assert.equal(canonical.length, 1);
				assert.equal(canonical[0].payload.status, 'FAIL');
			}
			assert.equal(calls, attempts);
			if (denied || scenario === 'lost') await assert.rejects(runtime.startExternalTransition(state), { code: 'OPERATION_NOT_PERMITTED' });
			else assert.deepEqual(await runtime.startExternalTransition(state), state);
			assert.equal(calls, attempts);
			if (pass) {
				const [closure] = store.quality.listClosures(state.runId);
				const registry = store.quality.getWorktree(state.runId, closure.registryId);
				const target = path.join(path.dirname(store.databasePath), registry.relativePath, file);
				const original = fs.readFileSync(target);
				fs.writeFileSync(target, 'changed');
				assert.deepEqual(await runtime.startExternalTransition(state), state);
				assert.equal(store.getRun(state.runId).targetTreeSha, state.targetTreeSha);
				assert.equal(store.getRun(state.runId).state, 'READY_FOR_GIT_APPROVAL');
				if (governedQa) fs.writeFileSync(target, original);
				assert.equal(calls, attempts);
			}
		},
	};
}
