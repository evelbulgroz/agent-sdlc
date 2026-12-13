import assert from 'node:assert/strict';
import test from 'node:test';
import { buildPhasePrompt } from './critic-prompt.ts';
import { PROMPT_MAX_BYTES } from '../policy/review-input-budget.ts';

function prompt(caseId, source, specSummary = 'Result is visible.') {
	return buildPhasePrompt({
		rootDir: process.cwd(), phase: 'qa', rubric: 'Review the callback.', specSummary,
		acceptanceCriteria: [`AC-${caseId.split('-')[1].split('.')[0]}: Given input. Then result. Cases: ${caseId}: Assert result.`],
		touchedFiles: source === undefined ? [] : [{ path: 'src/qa.spec.ts', content: source }],
	});
}

for (const [caseId, source, reason] of [
	['AC-03.1', undefined, 'excerpt-has-no-assertion'],
	['AC-03.2', 'test("@case AC-03.2 no assertion", () => { mockClear(); });', 'excerpt-has-no-assertion'],
	['AC-03.3', `test("@case AC-03.3 oversized", () => {\n${'c'.repeat(PROMPT_MAX_BYTES + 1)}\nexpect(1).toBe(1);\n});`, null],
]) {
	test(`@ac AC-03 @case ${caseId} unusable callback refuses QA prompt assembly`, () => {
		assert.throws(() => prompt(caseId, source), error => {
			assert.equal(error.code, 'INPUT_OVERSIZED');
			assert.ok(error.message.includes(caseId));
			if (reason) assert.ok(error.message.includes(reason));
			return true;
		});
	});
}

test('@ac AC-04 @case AC-04.1 callback stays reserved while an oversized summary shrinks', () => {
	const result = prompt('AC-04.1', 'test("@case AC-04.1 result", () => {\nmockClear();\nexpect(1).toBe(1);\n});', 's'.repeat(PROMPT_MAX_BYTES + 1));
	assert.ok(Buffer.byteLength(result, 'utf8') <= PROMPT_MAX_BYTES);
	assert.ok(result.includes('mockClear()'));
	assert.ok(result.includes('expect(1).toBe(1)'));
	assert.ok([...result].filter(char => char === 's').length < PROMPT_MAX_BYTES + 1);
});

test('@ac AC-04 @case AC-04.2 reservation omits the oversized setup line whole', () => {
	const fixed = [
		'test("@ac AC-04 @case AC-04.2 budget", () => {',
		'mockClear();', '', 'expect(1).toBe(1);', '});',
	];
	fixed[2] = 'c'.repeat(9000 - Buffer.byteLength(fixed.join('\n')));
	const source = fixed.join('\n');
	assert.equal(Buffer.byteLength(source), 9000);
	const result = prompt('AC-04.2', source, 's'.repeat(PROMPT_MAX_BYTES + 1));
	const excerpt = result.split('### Touched Test Excerpts\n')[1].split('\n\n### Preflight')[0];
	assert.ok(Buffer.byteLength(excerpt) <= 8192);
	assert.equal([...excerpt].filter(char => char === 'c').length, 4);
	assert.ok(excerpt.indexOf('@case AC-04.2') < excerpt.indexOf('mockClear()'));
	assert.ok(excerpt.indexOf('mockClear()') < excerpt.indexOf('expect(1).toBe(1)'));
	assert.ok(excerpt.endsWith('});'));
	assert.equal(result.includes('c'.repeat(64)), false);
	assert.ok(Buffer.byteLength(result) <= PROMPT_MAX_BYTES);
});

test('UTF-8 reservation preserves case order and rejects assertions that cannot fit', () => {
	const cases = ['AC-10.2', 'AC-10.1'];
	const result = buildPhasePrompt({
		rootDir: process.cwd(), phase: 'qa', rubric: 'Review.', specSummary: 's'.repeat(PROMPT_MAX_BYTES + 1),
		acceptanceCriteria: [cases.join(' ')],
		touchedFiles: [{ path: 'qa.spec.ts', content:
			'test("@case AC-10.1 first", () => { expect(1).toBe(1); });\n' +
			'test("@case AC-10.2 second", () => {\n' + 'é'.repeat(5000) + '\nmockClear();\nexpect(2).toBe(2);\n});' }],
	});
	const excerpts = result.split('### Touched Test Excerpts\n')[1];
	assert.ok(excerpts.indexOf('@case AC-10.2') < excerpts.indexOf('@case AC-10.1'));
	assert.ok(Buffer.byteLength(result) <= PROMPT_MAX_BYTES);
	assert.throws(() => prompt('AC-11.1',
		'test("@case AC-11.1 mandatory", () => {\nexpect("' + 'é'.repeat(4500) + '").toBe("");\n});'),
	error => error.code === 'INPUT_OVERSIZED' && error.message.includes('AC-11.1'));
});

test('explicit prepacked excerpts remain usable without callback lookup', () => {
	const result = buildPhasePrompt({ rootDir: process.cwd(), phase: 'qa', rubric: 'Review.',
		acceptanceCriteria: ['AC-01.1'], testExcerpts: 'e'.repeat(8192) });
	assert.ok(result.includes('e'.repeat(8192)));
});
