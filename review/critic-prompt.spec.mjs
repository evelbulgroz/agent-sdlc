import '../testing/use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REPOSITORY_ROOT } from '../persistence/run-paths.ts';
import { PROMPT_MAX_BYTES, PROMPT_MAX_LINES } from '../policy/review-input-budget.ts';
import {
	PROMPT_TRUNCATION_SUFFIX,
	buildPhasePrompt,
	estimateCriticPromptTokens,
	loadRubric,
	sliceSafe,
	truncatePromptToTokenCeiling,
} from './critic-prompt.ts';

test('loadRubric loads markdown rubric from repository or throws INVALID_CONTRACT', () => {
	const specRubric = loadRubric(REPOSITORY_ROOT, 'spec');
	assert.ok(specRubric.includes('Specification Quality & Invariant Rubric'));

	const planRubric = loadRubric(REPOSITORY_ROOT, 'plan');
	assert.ok(planRubric.includes('Implementation Plan Quality & Invariant Rubric'));
	assert.ok(planRubric.includes('complexityInputs'));
	assert.ok(planRubric.includes('slices[].acceptanceCriteria'));
	assert.ok(planRubric.includes('A file listed in `removedPaths` stays off `authoredPaths`'));
	assert.equal(specRubric.includes('removedPaths'), false);

	const codeRubric = loadRubric(REPOSITORY_ROOT, 'code');
	assert.ok(codeRubric.includes('Code Quality & Architecture Rubric'));

	const qaRubric = loadRubric(REPOSITORY_ROOT, 'qa');
	assert.ok(qaRubric.includes('Quality Assurance & Test Verification Rubric'));

	assert.throws(
		() => loadRubric('/tmp/nonexistent-root-dir-test', 'spec'),
		/Review rubric file missing for phase 'spec'/,
	);
});

test('loadRubric throws INVALID_CONTRACT when rubric file is empty', () => {
	const tmpDir = path.join(os.tmpdir(), `empty-rubric-${crypto.randomUUID().slice(0, 8)}`);
	const rubricDir = path.join(tmpDir, '.agents', 'review-rubrics');
	fs.mkdirSync(rubricDir, { recursive: true });
	fs.writeFileSync(path.join(rubricDir, 'spec.md'), '   \n  \n');
	try {
		assert.throws(
			() => loadRubric(tmpDir, 'spec'),
			(err) => err.code === 'INVALID_CONTRACT' && err.message.includes('Review rubric file is empty'),
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('@ac AC-01 @case AC-01.1 buildPhasePrompt with rootDir generates rubrics for all 4 phases', () => {
	const specPrompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'spec',
		documentText: '# Spec: Foo Feature\nDetails here.',
	});
	assert.ok(specPrompt.includes('Specification Quality & Invariant Rubric'));
	assert.ok(specPrompt.includes('Target Specification'));
	assert.ok(specPrompt.includes('# Spec: Foo Feature'));

	const planPrompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'plan',
		documentText: '# Implementation Plan\nSteps here.',
	});
	assert.ok(planPrompt.includes('Implementation Plan Quality & Invariant Rubric'));
	assert.ok(planPrompt.includes('Target Implementation Plan'));
	assert.ok(planPrompt.includes('# Implementation Plan'));

	const codePrompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'code',
		promptPolicy: 'Strict reviewer policy',
		specSummary: 'Add critic review',
		acceptanceCriteria: ['AC 1', 'AC 2'],
		diff: 'diff --git a/foo b/foo',
		touchedFiles: ['foo.mjs'],
	});
	assert.ok(codePrompt.includes('Code Quality & Architecture Rubric'));
	assert.ok(codePrompt.includes('AC 1'));
	assert.ok(codePrompt.includes('Strict reviewer policy'));

	const qaPrompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'qa',
		specSummary: 'Test suite validation',
		acceptanceCriteria: ['AC QA 1'],
		testOutput: 'Tests: 5 passed',
	});
	assert.ok(qaPrompt.includes('Quality Assurance & Test Verification Rubric'));
	assert.ok(qaPrompt.includes('Tests: 5 passed'));
	assert.ok(qaPrompt.includes('AC QA 1'));
});

test('@ac AC-01 @case AC-01.1 buildPhasePrompt rejects oversized assembled prompts with INPUT_OVERSIZED', () => {
	const hugeDoc = 'x'.repeat(PROMPT_MAX_BYTES + 1);

	assert.throws(
		() =>
			buildPhasePrompt({
				rootDir: REPOSITORY_ROOT,
				phase: 'spec',
				documentText: hugeDoc,
			}),
		(err) => err.code === 'INPUT_OVERSIZED' && err.message.includes('exceeds packing ceiling'),
	);

	const manyLinesDoc = Array.from({ length: PROMPT_MAX_LINES + 1 }, (_, i) => `Line ${i}`).join('\n');
	assert.throws(
		() =>
			buildPhasePrompt({
				rootDir: REPOSITORY_ROOT,
				phase: 'plan',
				documentText: manyLinesDoc,
			}),
		(err) => err.code === 'INPUT_OVERSIZED' && err.message.includes(`${PROMPT_MAX_LINES} lines`),
	);
});

test('AC-07: QA critic prompt receives assertion text, not mere paths, and truncates 3KB assertion to <=240 chars', () => {
	const hugeAssertion = 'y'.repeat(3000);
	const content1 = `
it('test one @ac AC-01', () => {
  expect(val1).toBe(1);
});
`;
	const content2 = `
it('test two @ac AC-02', () => {
  expect(val2).toEqual("${hugeAssertion}");
});
`;

	const prompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'qa',
		specSummary: 'Test spec',
		acceptanceCriteria: ['AC-01: first outcome. Given X. Then Y.', 'AC-02: second outcome. Given A. Then B.'],
		touchedFiles: [
			{ path: 'test/one.spec.ts', content: content1 },
			{ path: 'test/two.spec.ts', content: content2 },
		],
	});

	assert.ok(prompt.includes('test/one.spec.ts:2 it("test one @ac AC-01")'));
	assert.ok(prompt.includes('test/one.spec.ts:3 expect(val1).toBe(1);'));
	assert.ok(prompt.includes('test/two.spec.ts:2 it("test two @ac AC-02")'));
	assert.ok(prompt.includes('expect(val2)'));
	assert.ok(!prompt.includes(hugeAssertion)); // Truncated!
	assert.ok(prompt.includes('…'));
});

test('AC-09: Packing overflow fails closed with INPUT_OVERSIZED and hint to split run', () => {
	// Create a test file whose single test cannot fit within maxBytes
	const content = `
it('massive test', () => {
  expect(1).toBe(1);
});
`;
	assert.throws(
		() =>
			buildPhasePrompt({
				rootDir: REPOSITORY_ROOT,
				phase: 'qa',
				promptPolicy: 'x'.repeat(PROMPT_MAX_BYTES + 1),
				touchedFiles: [{ path: 'test/massive.spec.ts', content }],
			}),
		(err) => {
			assert.equal(err.code, 'INPUT_OVERSIZED');
			assert.ok(err.message.includes('split the run or reduce touched tests'));
			assert.ok(err.message.includes('bytes'));
			assert.ok(err.message.includes('lines'));
			assert.ok(!err.message.includes('skip QA'));
			assert.ok(!err.message.includes('approvedSpecHash'));
			return true;
		},
	);
});

test('@ac AC-01 @case AC-01.2 prompt truncation respects estimator ceilings for multibyte text', () => {
	const getTokens = (prompt) => Buffer.byteLength(prompt, 'utf8') + 64;
	const truncated = truncatePromptToTokenCeiling('é'.repeat(200), getTokens, 180);

	assert.ok(getTokens(truncated) <= 180);
	assert.match(truncated, /\[prompt truncated for token budget\]$/);
	assert.equal(truncatePromptToTokenCeiling('é'.repeat(200), getTokens, 1), '');
});

test('@ac AC-01 @case AC-01.2 multibyte prompts remain within the model prompt ceiling and never slice surrogate pairs', () => {
	const getTokens = (prompt) => Buffer.byteLength(prompt, 'utf8') + 64;
	const emojiText = '🚀🔥🎉✨'.repeat(50);
	const targetCeiling = 200;
	const truncatedEmoji = truncatePromptToTokenCeiling(emojiText, getTokens, targetCeiling);

	assert.ok(getTokens(truncatedEmoji) <= targetCeiling);
	assert.match(truncatedEmoji, /\[prompt truncated for token budget\]$/);

	for (let i = 0; i <= emojiText.length; i++) {
		const sliced = sliceSafe(emojiText, i);
		const decoded = Buffer.from(sliced, 'utf8').toString('utf8');
		assert.equal(decoded, sliced);
		assert.equal(sliced.includes('\uFFFD'), false);
	}

	const cjkText = '日本語テストテキスト'.repeat(30);
	const truncatedCjk = truncatePromptToTokenCeiling(cjkText, getTokens, 250);
	assert.ok(getTokens(truncatedCjk) <= 250);
	assert.match(truncatedCjk, /\[prompt truncated for token budget\]$/);
});

test('@ac AC-01 @case AC-01.2 truncatePromptToTokenCeiling leaves a prompt under the ceiling untouched', () => {
	const getTokens = (prompt) => Buffer.byteLength(prompt, 'utf8');
	assert.equal(truncatePromptToTokenCeiling('short prompt', getTokens, 1000), 'short prompt');
	const truncated = truncatePromptToTokenCeiling('x'.repeat(500), getTokens, 200);
	assert.ok(truncated.endsWith(PROMPT_TRUNCATION_SUFFIX));
	assert.ok(getTokens(truncated) <= 200);
});

test('@ac AC-01 @case AC-01.2 sliceSafe drops a trailing high surrogate instead of splitting the pair', () => {
	const text = 'a🚀b';
	assert.equal(sliceSafe(text, 2), 'a');
	assert.equal(sliceSafe(text, 3), 'a🚀');
	assert.equal(sliceSafe(text, 0), '');
	assert.equal(sliceSafe(text, 99), text);
});

test('estimateCriticPromptTokens returns a positive count that grows with the prompt', () => {
	const small = estimateCriticPromptTokens('hello');
	const large = estimateCriticPromptTokens('hello '.repeat(2000));
	assert.ok(Number.isInteger(small) && small > 0);
	assert.ok(large > small);
});

test('@ac AC-04 @case AC-04.1 loadRubric and buildPhasePrompt compose default protocol and philosophy rubrics when .agents/review-rubrics is absent', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'critic-standalone-'));
	try {
		for (const phase of ['spec', 'plan', 'code', 'qa']) {
			const rubric = loadRubric(tmpDir, phase);
			assert.ok(rubric.length > 0);
			const prompt = buildPhasePrompt({
				rootDir: tmpDir,
				phase,
				documentText: '# Sample Doc',
			});
			assert.ok(prompt.includes(rubric));
		}
		assert.throws(
			() => loadRubric(tmpDir, 'unknown-phase'),
			(err) => err.code === 'INVALID_CONTRACT',
		);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});

test('@ac AC-04 @case AC-04.2 @ac AC-03 loadRubric appends Layer 3 host rubric and matching pathScopedRules and stays within packing ceiling', () => {
	const pwaCodePrompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'code',
		specSummary: 'PWA change',
		acceptanceCriteria: ['AC-01'],
		touchedFiles: ['frontends/example-pwa-frontend/src/App.tsx'],
	});
	assert.ok(pwaCodePrompt.includes('Code Quality & Architecture Rubric'));
	assert.ok(pwaCodePrompt.includes('Host Code & Architecture Invariants'));
	assert.ok(pwaCodePrompt.includes('Path-Scoped Rules: Frontend PWA'));
	assert.equal(pwaCodePrompt.includes('Path-Scoped Rules: Backend Services'), false);
	assert.ok(Buffer.byteLength(pwaCodePrompt, 'utf8') <= PROMPT_MAX_BYTES);
	assert.ok(pwaCodePrompt.split('\n').length <= PROMPT_MAX_LINES);
});

test('@ac AC-07 QA classifies from every packed assertion in the citing test', () => {
	const rubric = loadRubric(REPOSITORY_ROOT, 'qa');
	assert.match(rubric, /later packed assertion can satisfy the Then when the first assertion does not/);
	assert.match(rubric, /GAP requires that no packed assertion in the citing tests addresses the Then/);
	assert.match(
		rubric,
		/representative quote is the packed assertion that addresses the Then rather than the first packed assertion/,
	);
	assert.match(rubric, /Prefer an `@oracle` test's assertion that addresses the Then/);
});

test('@ac AC-08 the plan rubric accepts source-constraint shadows and ordered overlap', () => {
	const rubric = loadRubric(REPOSITORY_ROOT, 'plan');
	assert.match(
		rubric,
		/shadow restating a spec failure defense or a source constraint is sufficient on a behavior-preserving change/,
	);
	assert.match(rubric, /`dependsOn` makes shared-path overlap ordered/);
	assert.match(rubric, /null `parentTreeSha` before execution is not evidence of two writers from one base/);
	assert.match(rubric, /A file listed in `removedPaths` stays off `authoredPaths`/);
});

test('@ac AC-09 the spec rubric allows a later task to cite a shared file and rejects an unmeasured distinct case', () => {
	const rubric = loadRubric(REPOSITORY_ROOT, 'spec');
	assert.match(
		rubric,
		/verification-plan citation of an AC is valid when the spec names a later task or slice that owns the AC and runs after the earlier task on the shared file/,
	);
	assert.match(rubric, /branch label of the parent Then is measurable/);
	assert.match(rubric, /distinct outcome without its own Given and Then is a P1/);
	assert.equal(rubric.includes('removedPaths'), false);
});

const OWNED_TEXT = 'AC-01: owned outcome OWNED-CRITERION-TEXT. Given the goal. Then the prompt keeps this sentence.';
const FOREIGN_TEXT = 'AC-02: foreign outcome FOREIGN-CRITERION-TEXT. Given a sibling goal. Then the prompt drops this sentence.';
const OBLIGATIONS_JSON = '{"schemaVersion":"1.0.0","sentinel":"OBLIGATIONS-DOCUMENT-SENTINEL","text":"FOREIGN-CRITERION-TEXT"}';
const OBLIGATIONS_HASH = crypto.createHash('sha256').update(OBLIGATIONS_JSON).digest('hex');

function promptWithBoundObligations(phase) {
	return buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase,
		documentText: ['# Goal', OWNED_TEXT, FOREIGN_TEXT, OBLIGATIONS_JSON].join('\n'),
		specSummary: [OWNED_TEXT, FOREIGN_TEXT, OBLIGATIONS_JSON].join('\n'),
		acceptanceCriteria: [OWNED_TEXT, FOREIGN_TEXT],
		ownedCriterionIds: ['AC-01'],
		obligations: {
			hash: OBLIGATIONS_HASH,
			criterionIds: ['AC-01', 'AC-02'],
			documentText: OBLIGATIONS_JSON,
		},
	});
}

function assertOwnedPrompt(prompt) {
	assert.ok(prompt.includes('OWNED-CRITERION-TEXT'));
	assert.ok(prompt.includes(OBLIGATIONS_HASH));
	assert.equal(prompt.includes('FOREIGN-CRITERION-TEXT'), false);
	assert.equal(prompt.includes('OBLIGATIONS-DOCUMENT-SENTINEL'), false);
	assert.equal(prompt.includes(OBLIGATIONS_JSON), false);
}

test('@ac AC-01 @case AC-01.1 @case AC-01.2 the spec critic prompt keeps the owned criterion and the obligations hash', () => {
	assertOwnedPrompt(promptWithBoundObligations('spec'));
});

test('@ac AC-02 @case AC-02.1 @case AC-02.2 one byte over the packing ceiling reports the byte count and the exact ceiling is accepted', () => {
	const seed = 'AC-01: owned. Given a seed. Then SEED.';
	const seeded = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'spec',
		documentText: seed,
		ownedCriterionIds: ['AC-01'],
	});
	const extra = PROMPT_MAX_BYTES - Buffer.byteLength(seeded, 'utf8');
	assert.ok(extra > 0);
	const accepted = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'spec',
		documentText: `${seed}${'x'.repeat(extra)}`,
		ownedCriterionIds: ['AC-01'],
	});
	assert.equal(Buffer.byteLength(accepted, 'utf8'), PROMPT_MAX_BYTES);
	assert.throws(
		() => buildPhasePrompt({
			rootDir: REPOSITORY_ROOT,
			phase: 'spec',
			documentText: `${seed}${'x'.repeat(extra + 1)}`,
			ownedCriterionIds: ['AC-01'],
		}),
		(err) => err.code === 'INPUT_OVERSIZED' && err.metadata.byteCount === PROMPT_MAX_BYTES + 1,
	);
});

test('@ac AC-03 @case AC-03.1 @case AC-03.2 plan and QA prompts omit the foreign criterion and the obligations document', () => {
	assertOwnedPrompt(promptWithBoundObligations('plan'));
	assertOwnedPrompt(promptWithBoundObligations('qa'));
});

test('@ac AC-04 @case AC-04.1 @case AC-04.2 a run with no obligations document still assembles the owned criterion', () => {
	const prompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'spec',
		documentText: OWNED_TEXT,
		ownedCriterionIds: ['AC-01'],
	});
	assert.equal(prompt.includes('### Obligations SHA-256'), false);
	assert.ok(prompt.includes('OWNED-CRITERION-TEXT'));
});

test('a bound obligations document with a missing hash rejects assembly before the byte check', () => {
	assert.throws(
		() => buildPhasePrompt({
			rootDir: REPOSITORY_ROOT,
			phase: 'spec',
			documentText: 'x'.repeat(PROMPT_MAX_BYTES + 1),
			ownedCriterionIds: ['AC-01'],
			obligations: { criterionIds: ['AC-01'], documentText: OBLIGATIONS_JSON },
		}),
		(err) => err.code === 'INVALID_CONTRACT' && err.message.includes('SHA-256') && err.code !== 'INPUT_OVERSIZED',
	);
});

test('a task criterion absent from the bound obligations document rejects assembly', () => {
	assert.throws(
		() => buildPhasePrompt({
			rootDir: REPOSITORY_ROOT,
			phase: 'spec',
			documentText: 'AC-09: missing. Given none. Then reject.',
			ownedCriterionIds: ['AC-09'],
			obligations: { hash: OBLIGATIONS_HASH, criterionIds: ['AC-01'], documentText: OBLIGATIONS_JSON },
		}),
		(err) => err.code === 'INVALID_CONTRACT' && err.message.includes('AC-09'),
	);
});

test('foreign criterion text is omitted whole rather than truncated to fit the ceiling', () => {
	const prompt = buildPhasePrompt({
		rootDir: REPOSITORY_ROOT,
		phase: 'spec',
		documentText: `${OWNED_TEXT}\nAC-02: FOREIGN-PREFIX-${'y'.repeat(20000)}`,
		ownedCriterionIds: ['AC-01'],
	});
	assert.ok(prompt.includes('OWNED-CRITERION-TEXT'));
	assert.equal(prompt.includes('FOREIGN-PREFIX-'), false);
});

test('@ac AC-10 the rubric files stay within the navigability budget', () => {
	for (const rel of [
		'defaults/protocol/qa.md',
		'defaults/protocol/plan.md',
		'defaults/protocol/spec.md',
		'critic-prompt.spec.mjs',
	]) {
		const data = fs.readFileSync(new URL(rel, import.meta.url));
		let lines = 0;
		for (const byte of data) if (byte === 10) lines += 1;
		assert.ok(lines <= 500 && data.length <= 20480, `${rel} ${lines} lines ${data.length} bytes`);
	}
});
