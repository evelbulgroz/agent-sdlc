import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { completeSpecJson } from '../testing/cli-test-support.ts';
import { commandRegistrationFixture } from '../testing/command-registration-fixture.ts';
import { adapterBindingHash, qualityPolicyHash, validateQualityPlan } from './contracts/quality-schema.ts';
import { PRODUCT_QUALITY_POLICY } from './product-quality-plan.ts';

const BULLET = 'A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count. Capacity is (S + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1). additionalCandidateReviews stays 1, followUpDispatches stays 1, and maxLogicalDispatches stays 24, so five such slices need 24 and six need 28. check-spec does not enforce this count. Authorize rejects a plan whose required capacity exceeds maxLogicalDispatches. Do not raise that cap.';
const CAPACITY_ERROR = 'quality review capacity 24 is below required 28';

const readme = fs.readFileSync(new URL('./README.md', import.meta.url), 'utf8');
const lines = readme.split('\n');
const ceilingsAt = lines.findIndex((line) => line.includes('Per-task ceilings'));
const bullet = lines[ceilingsAt + 1] ?? '';

function countedSlices(kind, count) {
	return Array.from({ length: count }, (_, index) => ({
		sliceId: `${kind}-${index + 1}`,
		kind,
	}));
}

function enablingSlice() {
	return { sliceId: 'enable', kind: 'enabling' };
}

function qualityPlan(slices) {
	const adapter = commandRegistrationFixture();
	return {
		qualityPolicy: PRODUCT_QUALITY_POLICY,
		qualityPolicyHash: qualityPolicyHash(PRODUCT_QUALITY_POLICY),
		adapterBindings: [adapter],
		evidenceObligations: [{
			obligationId: 'obligation-one',
			criterionId: 'AC-01',
			caseId: 'AC-01.1',
			owner: { kind: 'task', id: 'task-one' },
			observableOutcome: 'The result is visible.',
			setupAction: 'Open the screen and perform the action.',
			expectedResult: 'The expected result is displayed.',
			layer: 'unit',
			requiredCapabilities: [],
			implementationPaths: ['src/main.ts'],
			testCases: [{ file: 'src/main.spec.ts', caseKey: 'case-one' }],
			adapterBindingHash: adapterBindingHash(adapter),
			profileId: 'unit',
		}],
		slices,
	};
}

function assertCapacityRejects(slices) {
	assert.throws(() => validateQualityPlan(qualityPlan(slices)), (error) => {
		assert.ok(error instanceof Error);
		assert.equal(error.message, CAPACITY_ERROR);
		return true;
	});
}

function runCheckSpecCli(args) {
	const result = spawnSync(
		process.execPath,
		[fileURLToPath(new URL('../cli/cli.ts', import.meta.url)), 'check-spec', ...args],
		{ cwd: REPOSITORY_ROOT, encoding: 'utf8', timeout: 60_000 },
	);
	let parsed;
	try {
		parsed = JSON.parse(result.stdout);
	} catch {
		throw new Error(`check-spec status ${result.status}\n${result.stdout}\n${result.stderr}`);
	}
	return { status: result.status, parsed };
}

const shadowPaths = {
	unhappy: 'rejected mutation',
	timeout: 'deadline exceeded',
	empty: 'no delta',
	boundary: 'scope escape',
};

function manifestTask(sliceId, prefix, dependsOn = []) {
	return {
		taskId: `${sliceId}-task`,
		sliceId,
		targetPackage: 'tools',
		authoredPaths: [`${prefix}/page.mjs`, `${prefix}/page.spec.mjs`],
		pathPrefixes: [prefix],
		generatedOutputs: [],
		dependsOn,
		deliveryLayers: ['tooling'],
		dependencyMutations: [],
		shadowPaths,
		verificationCommand: ['pnpm', 'run', 'test:unit'],
		generatorCommand: null,
	};
}

function sixSliceManifest(withEnabling) {
	const slices = [];
	const tasks = [];
	if (withEnabling) {
		slices.push({
			sliceId: 'enable',
			kind: 'enabling',
			goal: 'Prepare the shared boundary.',
			acceptanceCriteria: [],
			dependsOn: [],
		});
		tasks.push({
			...manifestTask('enable', 'tools/agent-sdlc/enable'),
			authoredPaths: ['tools/agent-sdlc/enable/setup.mjs'],
		});
	}
	for (let index = 1; index <= 6; index += 1) {
		const sliceId = `slice-${index}`;
		const dependsOnSlice = withEnabling && index === 1;
		slices.push({
			sliceId,
			kind: 'vertical',
			goal: `Deliver slice ${index}.`,
			acceptanceCriteria: [`AC-0${index}`],
			dependsOn: dependsOnSlice ? ['enable'] : [],
		});
		const previousTaskId = tasks.at(-1)?.taskId;
		tasks.push(manifestTask(
			sliceId,
			`tools/agent-sdlc/slice-0${index}`,
			previousTaskId ? [previousTaskId] : [],
		));
	}
	return { schemaVersion: '1.0.0', slices, tasks };
}

function sixSliceGoal() {
	return completeSpecJson({
		touchedSurfaces: ['tools/agent-sdlc'],
		acceptanceCriteria: [1, 2, 3, 4, 5, 6].map((index) =>
			`AC-0${index}: Result ${index} is visible. Given screen ${index}. Then result ${index} appears.`),
	});
}

function assertReady(manifest) {
	const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-slice-cap-'));
	try {
		const goal = path.join(temp, 'goal.json');
		const tasks = path.join(temp, 'tasks.json');
		fs.writeFileSync(goal, JSON.stringify(sixSliceGoal()));
		fs.writeFileSync(tasks, JSON.stringify(manifest));
		const outcome = runCheckSpecCli(['--goal-file', goal, '--task-plan-file', tasks, '--json']);
		assert.equal(outcome.status, 0, JSON.stringify(outcome.parsed));
		assert.equal(outcome.parsed.ok, true);
		assert.equal(outcome.parsed.ready, true, JSON.stringify(outcome.parsed));
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}
}

test('@ac AC-02 @case AC-02.1 the policy bullet states the five-slice cap and leaves enabling slices out', () => {
	assert.equal(bullet, `   - ${BULLET}`);
	assert.match(bullet, /at most five slices whose kind is vertical or activation/);
	assert.match(bullet, /Enabling slices stay outside that count/);
});

test('@ac AC-02 @case AC-02.2 the policy bullet records 24 for five slices and 28 for six', () => {
	assert.match(bullet, /Capacity is \(S \+ 1\) \* \(additionalCandidateReviews \+ 1\) \* \(followUpDispatches \+ 1\)/);
	assert.match(bullet, /additionalCandidateReviews stays 1/);
	assert.match(bullet, /followUpDispatches stays 1/);
	assert.match(bullet, /maxLogicalDispatches stays 24/);
	assert.match(bullet, /five such slices need 24/);
	assert.match(bullet, /six need 28/);
});

test('@ac AC-02 @case AC-02.3 the policy bullet leaves enforcement to authorize', () => {
	assert.match(bullet, /check-spec does not enforce this count/);
	assert.match(bullet, /Authorize rejects a plan whose required capacity exceeds maxLogicalDispatches/);
	assert.match(bullet, /Do not raise that cap/);
	assert.ok(readme.split('\n').length <= 500);
	assert.ok(Buffer.byteLength(readme) <= 20480);
});

test('@ac AC-03 @case AC-03.1 check-spec stays ready for six vertical slices', () => {
	assertReady(sixSliceManifest(false));
	assertReady(sixSliceManifest(true));
});

test('@ac AC-03 @case AC-03.2 validateQualityPlan rejects six counted slices at the default cap', () => {
	assertCapacityRejects(countedSlices('vertical', 6));
	assertCapacityRejects(countedSlices('activation', 6));
	assert.equal(validateQualityPlan(qualityPlan(countedSlices('vertical', 5))).qualityPolicyHash, qualityPolicyHash(PRODUCT_QUALITY_POLICY));
	assert.equal(
		validateQualityPlan(qualityPlan([...countedSlices('vertical', 5), enablingSlice()])).qualityPolicy.review.maxLogicalDispatches,
		24,
	);
	assertCapacityRejects([...countedSlices('vertical', 6), enablingSlice()]);
});

test('@ac AC-03 @case AC-03.3 the default policy needs 24 dispatches for five slices and 28 for six', () => {
	const { additionalCandidateReviews, followUpDispatches, review } = PRODUCT_QUALITY_POLICY;
	assert.equal(additionalCandidateReviews, 1);
	assert.equal(followUpDispatches, 1);
	assert.equal(review.maxLogicalDispatches, 24);
	assert.equal((5 + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1), 24);
	assert.equal((6 + 1) * (additionalCandidateReviews + 1) * (followUpDispatches + 1), 28);
});
