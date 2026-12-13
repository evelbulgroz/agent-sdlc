import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { QualityPolicySchema, RetrievalPolicySchema } from './contracts/quality-schema.ts';
import { buildQualityPolicy } from '../acceptance/experiment-config.ts';
import { PRODUCT_QUALITY_POLICY } from './product-quality-plan.ts';
import { validateCanaryQualityPolicy, validateExperimentConfiguration } from '../acceptance/experiment-budget.ts';
import { buildExperiment } from '../acceptance/experiment-config.ts';
import {
	CANDIDATE_MAX_BYTES,
	CANDIDATE_MAX_LINES,
	CRITIC_MAX_PROMPT_TOKENS,
	PACKET_MAX_BYTES,
	PACKET_MAX_LINES,
	PLAN_DOCUMENT_MAX_BYTES,
	PROMPT_MAX_BYTES,
	PROMPT_MAX_LINES,
	REVIEWER_MAX_PROMPT_TOKENS,
	SPECIFIER_MAX_PROMPT_TOKENS,
} from './review-input-budget.ts';
import { buildPhasePrompt, estimateCriticPromptTokens } from '../review/critic-prompt.ts';
import { packPlanDocument } from '../review/critic-input-packing.ts';
import { packQualityEvidencePacket } from '../review/quality-evidence-packing.ts';
import { loadRubric } from '../review/critic-prompt.ts';
import { SPEC_PACKING_TARGET_BYTES } from '../review/critic-input-packing.ts';
import { DEFAULT_MAX_BYTES } from '../review/excerpt-extractor.ts';
import { NAVIGABILITY_LINE_CEILING, NAVIGABILITY_BYTE_CEILING } from '../testing/navigability-support.mjs';

function makeAc02Packet() {
	const root = fs.mkdtempSync('/tmp/review-input-budget-ac02-');
	try {
		fs.mkdirSync(`${root}/src`);
		const implementation = `${'a'.repeat(19_980)}${'\n'.repeat(500)}`;
		assert.equal(Buffer.byteLength(implementation, 'utf8'), 20_480);
		assert.equal((implementation.match(/\n/g) ?? []).length, 500);
		fs.writeFileSync(`${root}/src/page.ts`, implementation);
		const cases = Array.from({ length: 6 }, (_, index) =>
			`test("@case AC-02.${index + 1}", () => { assert.equal(1, 1); });`);
		let source = cases.join('\n');
		assert.ok(source.length < 4_376);
		source = `${source}\n${'x'.repeat(4_376 - Buffer.byteLength(source, 'utf8') - 1)}`;
		assert.equal(Buffer.byteLength(source, 'utf8'), 4_376);
		fs.writeFileSync(`${root}/src/page.spec.ts`, source);
		const obligations = Array.from({ length: 6 }, (_, index) => ({
			obligationId: `obligation-${index + 1}`,
			criterionId: 'AC-02',
			caseId: `AC-02.${index + 1}`,
			owner: { kind: 'slice', id: 'slice-budget' },
			observableOutcome: 'The packet is complete.',
			setupAction: 'Pack the evidence packet.',
			expectedResult: 'The implementation and cases are present.',
			layer: 'unit',
			requiredCapabilities: [],
			implementationPaths: ['src/page.ts'],
			testCases: [{ file: 'src/page.spec.ts', caseKey: `case-${index + 1}` }],
			adapterBindingHash: 'a'.repeat(64),
			profileId: 'unit',
		}));
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations,
			receipts: [{ receiptHash: 'b'.repeat(64), completion: {
				invocation: { status: 'completed' },
				receipt: { status: 'passed', dischargedObligationIds: obligations.map((entry) => entry.obligationId) },
				report: { cases: obligations.map((entry, index) => ({
					file: 'src/page.spec.ts',
					caseKey: `case-${index + 1}`,
					obligationIds: [entry.obligationId],
					outcome: 'passed',
					exercisedCapabilities: [],
					attempts: [{ index: 0, outcome: 'passed', durationMs: 1 }],
				})) },
				observations: { before: null, after: null, signal: null, durationMs: 1 },
			} }],
			policy: { retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES } },
		});
		return { implementation, packet, source };
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}
import { sha256 } from '../policy/contracts.ts';
import { commandRegistrationFixture } from '../testing/command-registration-fixture.ts';

test('@ac AC-01 @case AC-01.1 temporary leaf exports and retrieval schema', () => {
	assert.equal(PACKET_MAX_BYTES, 65_536);
	assert.equal(PACKET_MAX_LINES, 2_000);
	assert.equal(CANDIDATE_MAX_BYTES, 131_072);
	assert.equal(CANDIDATE_MAX_LINES, 4_000);
	assert.equal(PROMPT_MAX_BYTES, 81_920);
	assert.equal(PROMPT_MAX_LINES, 2_000);
	assert.equal(CRITIC_MAX_PROMPT_TOKENS, 98_304);
	assert.equal(PLAN_DOCUMENT_MAX_BYTES, 65_536);
	assert.equal(SPECIFIER_MAX_PROMPT_TOKENS, 32_768);
	assert.equal(REVIEWER_MAX_PROMPT_TOKENS, 32_768);
	const retrieval = {
		maxPacketBytes: PACKET_MAX_BYTES,
		maxPacketLines: PACKET_MAX_LINES,
		maxTotalBytesPerCandidate: CANDIDATE_MAX_BYTES,
		maxTotalLinesPerCandidate: CANDIDATE_MAX_LINES,
	};
	assert.deepEqual(RetrievalPolicySchema.parse(retrieval), retrieval);
});

test('@ac AC-01 @case AC-01.2 old retrieval is rejected', () => {
	const policy = buildQualityPolicy();
	const oldPacket = structuredClone(policy);
	oldPacket.retrieval.maxPacketBytes = 24_576;
	assert.equal(QualityPolicySchema.safeParse(oldPacket).success, false);
});

test('@ac AC-01 @case AC-01.3 product counters and canary policy remain bounded', () => {
	const policy = PRODUCT_QUALITY_POLICY;
	assert.equal(policy.retrieval.maxPacketBytes, PACKET_MAX_BYTES);
	assert.equal(policy.retrieval.maxPacketLines, PACKET_MAX_LINES);
	assert.equal(policy.retrieval.maxTotalBytesPerCandidate, CANDIDATE_MAX_BYTES);
	assert.equal(policy.retrieval.maxTotalLinesPerCandidate, CANDIDATE_MAX_LINES);
	assert.equal(policy.review.maxInputTokens, 768_000);
	assert.equal(policy.execution.maxInvocations, 48);
	assert.equal(policy.execution.maxTotalDurationMs, 1_800_000);
	assert.equal(policy.followUpDispatches, 1);
	assert.equal(policy.additionalCandidateReviews, 1);
	assert.equal(validateCanaryQualityPolicy(policy), true);
});

test('@ac AC-02 @case AC-02.1 a navigability-max implementation file fits the production packet', () => {
	const fixture = makeAc02Packet();
	assert.equal(fixture.packet.status, 'complete', fixture.packet.reason ?? '');
	assert.equal(fixture.packet.files.find((entry) => entry.path === 'src/page.ts')?.content, fixture.implementation);
	assert.ok(fixture.packet.byteCount <= PACKET_MAX_BYTES);
	assert.equal(Buffer.byteLength(fixture.source, 'utf8'), 4_376);
});

test('@ac AC-02 @case AC-02.2 production packet stays within the QA prompt ceilings', () => {
	const fixture = makeAc02Packet();
	const prompt = buildPhasePrompt({
		rootDir: process.cwd(),
		phase: 'qa',
		rubric: loadRubric(process.cwd(), 'qa'),
		testOutput: fixture.packet.text,
	});
	assert.ok(Buffer.byteLength(prompt, 'utf8') <= PROMPT_MAX_BYTES);
	assert.ok(prompt.split('\n').length <= PROMPT_MAX_LINES);
	assert.ok(estimateCriticPromptTokens(prompt) <= CRITIC_MAX_PROMPT_TOKENS);
});

test('@ac AC-03 @case AC-03.1 implementation file one byte over the production packet fails closed', () => {
	const root = fs.mkdtempSync('/tmp/review-input-budget-overflow-');
	try {
		fs.mkdirSync(`${root}/review`);
		fs.writeFileSync(`${root}/review/page.tsx`, 'a'.repeat(PACKET_MAX_BYTES + 1));
		fs.writeFileSync(`${root}/review/page.spec.ts`, 'test("AC-03.1", () => { assert.equal(1, 1); });');
		const obligation = {
			obligationId: 'obligation-ac-03',
			criterionId: 'AC-03',
			caseId: 'AC-03.1',
			owner: { kind: 'slice', id: 'slice-budget' },
			observableOutcome: 'The packet rejects overflow.',
			setupAction: 'Pack evidence.',
			expectedResult: 'The exact remainder reason is returned.',
			layer: 'unit',
			requiredCapabilities: [],
			implementationPaths: ['review/page.tsx'],
			testCases: [{ file: 'review/page.spec.ts', caseKey: 'case-ac-03' }],
			adapterBindingHash: 'a'.repeat(64),
			profileId: 'unit',
		};
		const packet = packQualityEvidencePacket({
			worktreeDir: root,
			obligations: [obligation],
			receipts: [{ receiptHash: 'b'.repeat(64), completion: {
				invocation: { status: 'completed' },
				receipt: { status: 'passed', dischargedObligationIds: ['obligation-ac-03'] },
				report: { cases: [{ file: 'review/page.spec.ts', caseKey: 'case-ac-03', obligationIds: ['obligation-ac-03'], outcome: 'passed', exercisedCapabilities: [], attempts: [{ index: 0, outcome: 'passed', durationMs: 1 }] }] },
				observations: { before: null, after: null, signal: null, durationMs: 1 },
			} }],
			policy: { retrieval: { maxPacketBytes: PACKET_MAX_BYTES, maxPacketLines: PACKET_MAX_LINES } },
		});
		assert.equal(packet.status, 'insufficient_evidence');
		assert.equal(packet.reason, `Implementation source exceeds the packet: review/page.tsx is ${PACKET_MAX_BYTES + 1} bytes and ${PACKET_MAX_BYTES} bytes remain`);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test('@ac AC-03 @case AC-03.2 assembled spec prompt one byte over fails closed', () => {
	const seed = 'AC-01: owned. Given a seed. Then SEED.';
	const base = buildPhasePrompt({
		rootDir: process.cwd(),
		phase: 'spec',
		documentText: seed,
	});
	const extra = PROMPT_MAX_BYTES - Buffer.byteLength(base, 'utf8');
	const accepted = buildPhasePrompt({
		rootDir: process.cwd(),
		phase: 'spec',
		documentText: `${seed}${'x'.repeat(extra)}`,
	});
	assert.equal(Buffer.byteLength(accepted, 'utf8'), PROMPT_MAX_BYTES);
	assert.throws(
		() => buildPhasePrompt({
			rootDir: process.cwd(),
			phase: 'spec',
			documentText: `${seed}${'x'.repeat(extra + 1)}`,
		}),
		(error) => error.code === 'INPUT_OVERSIZED' &&
			error.metadata.byteCount === PROMPT_MAX_BYTES + 1 &&
			error.metadata.maxBytes === PROMPT_MAX_BYTES,
	);
});

test('@ac AC-03 @case AC-03.3 plan document ceiling fails closed', () => {
	const adapter = commandRegistrationFixture({
		adapterId: 'budget-plan',
		limits: { timeoutMs: 1000, maxReportBytes: 10_000, maxArtifactBytes: 1000, maxArtifacts: 1 },
	});
	const plan = {
		schemaVersion: '2.0.0',
		runId: '2026-12-13-budget',
		planPolicyHash: 'a'.repeat(64),
		baseCommitSha: 'b'.repeat(40),
		slices: [{ sliceId: 'slice', kind: 'vertical', goal: 'Budget', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
		tasks: [{
			taskId: 'task',
			sliceId: 'slice',
			title: 'Budget',
			targetPackage: 'policy',
			pathPrefixes: ['policy'],
			dependsOn: [],
			integrationOrder: 0,
			verificationCommand: ['pnpm', 'run', 'test:unit'],
		}],
		integrationOrder: ['task'],
		isParallel: false,
		createdAt: '2026-12-13T12:00:00.000Z',
		qualityPolicy: buildQualityPolicy(),
		qualityPolicyHash: sha256(buildQualityPolicy()),
		adapterBindings: [adapter],
		evidenceObligations: [{
			obligationId: 'obligation-ac-01',
			criterionId: 'AC-01',
			caseId: null,
			owner: { kind: 'slice', id: 'slice' },
			observableOutcome: 'The result is visible.',
			setupAction: 'Read the result.',
			expectedResult: 'The result is displayed.',
			layer: 'unit',
			requiredCapabilities: [],
			implementationPaths: ['policy/review-input-budget.ts'],
			testCases: [{ file: 'policy/review-input-budget.spec.mjs', caseKey: 'budget' }],
			adapterBindingHash: sha256(adapter),
			profileId: 'unit',
		}],
	};
	const measurePlan = (goalLength) => {
		const candidate = structuredClone(plan);
		candidate.slices[0].goal = 'g'.repeat(goalLength);
		try {
			return Buffer.byteLength(packPlanDocument(candidate), 'utf8');
		} catch (error) {
			const match = error instanceof Error
				? error.message.match(/Plan critic document has (\d+) bytes/)
				: null;
			return match ? Number(match[1]) : -1;
		}
	};
	let low = 0;
	let high = PLAN_DOCUMENT_MAX_BYTES + 1;
	let exactLength = null;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const size = measurePlan(middle);
		if (size === PLAN_DOCUMENT_MAX_BYTES + 1) {
			exactLength = middle;
			break;
		}
		if (size < PLAN_DOCUMENT_MAX_BYTES + 1) low = middle + 1;
		else high = middle - 1;
	}
	assert.notEqual(exactLength, null);
	plan.slices[0].goal = 'g'.repeat(exactLength);
	assert.throws(
		() => packPlanDocument(plan),
		(error) => error.code === 'INVALID_CONTRACT' &&
			error.message.includes(String(PLAN_DOCUMENT_MAX_BYTES)),
	);
});

test('@ac AC-04 @case AC-04.1 role and canary ceilings agree', () => {
	const critic = JSON.parse(fs.readFileSync('roles/defaults/roles/critic-reviewer.json', 'utf8'));
	const specifier = JSON.parse(fs.readFileSync('roles/defaults/roles/specifier.json', 'utf8'));
	const reviewer = JSON.parse(fs.readFileSync('roles/defaults/roles/reviewer.json', 'utf8'));
	assert.equal(critic.requestedLimits.maxPromptTokens, CRITIC_MAX_PROMPT_TOKENS);
	assert.equal(specifier.requestedLimits.maxPromptTokens, SPECIFIER_MAX_PROMPT_TOKENS);
	assert.equal(reviewer.requestedLimits.maxPromptTokens, REVIEWER_MAX_PROMPT_TOKENS);
});

test('@ac AC-04 @case AC-04.2 canary rejects old and raised retrieval', () => {
	assert.equal(validateCanaryQualityPolicy(buildQualityPolicy()), true);
	const policy = structuredClone(buildQualityPolicy());
	policy.retrieval.maxPacketBytes = 24_576;
	assert.throws(() => validateCanaryQualityPolicy(policy));
	policy.retrieval.maxPacketBytes = PACKET_MAX_BYTES + 1;
	assert.throws(() => validateCanaryQualityPolicy(policy));
});

test('@ac AC-04 @case AC-04.3 critic clamp names the leaf constant', () => {
	const source = fs.readFileSync('review/critic-review.ts', 'utf8');
	assert.match(source, /CRITIC_MAX_PROMPT_TOKENS/);
	assert.doesNotMatch(source, /32000|32_000/);
	const roleLimits = { maxPromptTokens: 98_304, maxCompletionTokens: 6_000, maxPhysicalAttempts: 3,
		maxRetriesPerRoute: 2, maxFailovers: 1 };
	const roleRecord = { roles: [
		{ roleId: 'specifier', requestedLimits: { maxPromptTokens: 32_768, maxCompletionTokens: 6_000, maxPhysicalAttempts: 1, maxRetriesPerRoute: 1, maxFailovers: 1 } },
		{ roleId: 'implementer', requestedLimits: { maxPromptTokens: 968_000, maxCompletionTokens: 48_000, maxPhysicalAttempts: 1, maxRetriesPerRoute: 1, maxFailovers: 1 } },
		{ roleId: 'reviewer', requestedLimits: { maxPromptTokens: 32_768, maxCompletionTokens: 6_000, maxPhysicalAttempts: 1, maxRetriesPerRoute: 1, maxFailovers: 1 } },
		{ roleId: 'critic-reviewer', requestedLimits: roleLimits },
	] };
	const experiment = buildExperiment(roleRecord, '2026-12-13-budget');
	experiment.dispatchInventory = experiment.dispatchInventory.map((entry) =>
		entry.roleId === 'critic-reviewer' ? { ...entry, maxPromptTokens: 120_001 } : entry);
	assert.throws(() => validateExperimentConfiguration(experiment), /EvidenceAdmissionError|invalid dispatch inventory/);
});

test('@ac AC-05 @case AC-05.1 unchanged implementation and navigability ceilings', () => {
	const maintenance = fs.readFileSync('cli/commands/maintenance.ts', 'utf8');
	assert.match(maintenance, /IMPLEMENTATION_FILE_CEILING\s*=\s*24_576/);
	assert.equal(SPEC_PACKING_TARGET_BYTES, 20_480);
	assert.equal(DEFAULT_MAX_BYTES, 24_576);
	assert.equal(NAVIGABILITY_LINE_CEILING, 500);
	assert.equal(NAVIGABILITY_BYTE_CEILING, 20_480);
	const implementer = JSON.parse(fs.readFileSync('roles/defaults/roles/implementer.json', 'utf8'));
	assert.equal(implementer.requestedLimits.maxPromptTokens, 968_000);
});

test('@ac AC-05 @case AC-05.2 unchanged implementer and excerpt defaults', () => {
	const skill = fs.readFileSync('host/skill-templates/specification-workflow/SKILL.md', 'utf8');
	const sizeSection = skill.slice(skill.indexOf('## Implementation file size'), skill.indexOf('## Check and hand off'));
	assert.match(sizeSection, /24576/);
	const taskPlans = [
		...fs.readdirSync('docs/specs/ready').filter((name) => name.endsWith('.tasks.json')),
	];
	for (const name of taskPlans) {
		const plan = JSON.parse(fs.readFileSync(`docs/specs/ready/${name}`, 'utf8'));
		for (const task of plan.tasks ?? []) {
			assert.equal((task.authoredPaths ?? []).includes('review/excerpt-extractor.ts'), false);
		}
	}
});
