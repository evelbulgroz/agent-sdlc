import assert from 'node:assert/strict';
import test from 'node:test';
import { excerptObligatedCases } from './obligation-case-excerpt.ts';

function excerpt(source, caseId, filePath = 'example.spec.ts') {
	return excerptObligatedCases({ filePath, source, caseIds: [caseId], maxBytes: 24576 });
}

test('@ac AC-01 @case AC-01.1 destructured async callbacks retain their complete body', () => {
	const source = `test('@case AC-01.1 page', async ({ page }) => {
  await page.goto('/');
  expect(page).toBeTruthy();
});
test('neighbor', () => { expect('neighbor').toBeTruthy(); });`;
	const result = excerpt(source, 'AC-01.1');
	assert.deepEqual(result.missingCaseIds, []);
	assert.match(result.text, /async \(\{ page \}\) =>/);
	assert.ok(result.text.includes("await page.goto('/')"));
	assert.ok(result.text.includes('expect(page).toBeTruthy()'));
	assert.ok(result.text.endsWith('});'));
	assert.ok(!result.text.includes('neighbor'));
});

test('@ac AC-01 @case AC-01.2 nested callbacks remain inside the outer excerpt', () => {
	const source = `it('@case AC-01.2 nested', () => {
  [1].map(value => { return value + 1; });
  expect(2).toBe(2);
});
it('neighbor', () => assert(true));`;
	const result = excerpt(source, 'AC-01.2');
	assert.deepEqual(result.missingCaseIds, []);
	assert.ok(result.text.includes('return value + 1'));
	assert.ok(result.text.includes('expect(2).toBe(2)'));
	assert.ok(!result.text.includes('neighbor'));
});

test('@ac AC-02 @case AC-02.1 function expressions are selected', () => {
	const result = excerpt(`test('@case AC-02.1 function', function () { assert(true); });
test('other', () => assert(false));`, 'AC-02.1');
	assert.deepEqual(result.missingCaseIds, []);
	assert.ok(result.text.includes('function () { assert(true); }'));
	assert.ok(!result.text.includes('other'));
});

test('@ac AC-02 @case AC-02.2 braces in comments and strings do not alter callback boundaries', () => {
	const result = excerpt(`it('@case AC-02.2 blocks', () => {
  if (true) { const text = '}'; /* } */ expect(text).toBe('}'); }
  assert(true);
});
it('neighbor', () => assert(false));`, 'AC-02.2');
	assert.deepEqual(result.missingCaseIds, []);
	assert.ok(result.text.includes('assert(true)'));
	assert.ok(!result.text.includes('neighbor'));
});

test('@ac AC-03 @case AC-03.1 syntax errors leave the requested case missing', () => {
	const result = excerpt(`test('@case AC-03.1 invalid', () => { expect(1).toBe(1);`, 'AC-03.1');
	assert.deepEqual(result, { text: '', missingCaseIds: ['AC-03.1'] });
});

test('@ac AC-03 @case AC-03.2 dynamic titles do not satisfy a case', () => {
	const result = excerpt('test(`@case AC-03.2 ${dynamic}`, () => { expect(1).toBe(1); });', 'AC-03.2');
	assert.deepEqual(result, { text: '', missingCaseIds: ['AC-03.2'] });
});

test('@ac AC-02 @case AC-02.3 modifiers and each calls retain static title resolution', () => {
	const calls = [
		`test.only('@case AC-02.3 only', () => expect(1).toBe(1));`,
		`it.skip('@case AC-02.3 skip', () => assert(true));`,
		`test.concurrent('@case AC-02.3 concurrent', () => assert(true));`,
		`test.each([[1]])('@case AC-02.3 each', () => assert(true));`,
		'test.each`value\\n${1}`("@case AC-02.3 tagged", () => assert(true));',
		`test('@case ' + 'AC-02.3 constant', () => assert(true));`,
	];
	for (const source of calls) {
		const result = excerpt(source, 'AC-02.3');
		assert.deepEqual(result.missingCaseIds, [], source);
		assert.ok(result.text.includes('@case AC-02.3'), source);
	}
});

test('@ac AC-03 @case AC-03.3 assertions outside the body do not satisfy the case', () => {
	const source = `test('@case AC-03.3 parameter', ({ value = 'expect(' }) => { return value; });
test('neighbor', () => { expect(true).toBe(true); });`;
	assert.deepEqual(excerpt(source, 'AC-03.3'), { text: '', missingCaseIds: ['AC-03.3'] });
});

test('@ac AC-03 @case AC-03.4 unsupported callback references are missing', () => {
	assert.deepEqual(excerpt("test('@case AC-03.4 callback', handler);", 'AC-03.4'),
		{ text: '', missingCaseIds: ['AC-03.4'] });
});
