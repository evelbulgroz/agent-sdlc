import assert from 'node:assert/strict';
import test from 'node:test';
import { excerptObligatedCases } from './obligation-case-excerpt.ts';

test('@ac AC-02 @case AC-02.1 obligated excerpt retains mock clearing and its assertion', () => {
	const source = `it('@case AC-02.1 removes the log', () => {
  expect(port.deleteLog).toHaveBeenCalledTimes(1);
  mockClear();
  expect(port.deleteLog).toHaveBeenCalledTimes(1);
});`;
	const excerpt = excerptObligatedCases({ filePath: 'delete.spec.ts', source,
		caseIds: ['AC-02.1'], maxBytes: 24576 });
	assert.deepEqual(excerpt.missingCaseIds, []);
	assert.ok(excerpt.text.includes('@case AC-02.1'));
	assert.ok(excerpt.text.includes('mockClear()'));
	assert.ok(excerpt.text.includes('toHaveBeenCalledTimes(1)'));
});
