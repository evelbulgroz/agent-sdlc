import assert from 'node:assert/strict';
import test from 'node:test';
import { completeSpecJson } from '../testing/cli-test-support.ts';
import { measureSpecPrompt, SPEC_PROMPT_MAX_BYTES, SPEC_PROMPT_MAX_LINES } from './critic-prompt.ts';
import { PROMPT_MAX_BYTES } from '../policy/review-input-budget.ts';

test('@ac AC-01 @case AC-01.1 oversized spec reports the exported packing ceilings', () => {
	const result = measureSpecPrompt(completeSpecJson({ goal: 's'.repeat(PROMPT_MAX_BYTES + 1) }), process.cwd());
	assert.equal(result.fits, false);
	assert.ok(result.byteCount > result.maxBytes);
	assert.equal(result.maxBytes, SPEC_PROMPT_MAX_BYTES);
	assert.equal(result.maxLines, SPEC_PROMPT_MAX_LINES);
});

test('@ac AC-01 @case AC-01.2 short complete spec fits the critic prompt', () => {
	const result = measureSpecPrompt(completeSpecJson(), process.cwd());
	assert.equal(result.fits, true);
	assert.ok(result.byteCount <= result.maxBytes);
	assert.ok(result.lineCount <= result.maxLines);
});

test('spec measurement includes only the obligations hash and measures UTF-8 bytes', () => {
	const plain = measureSpecPrompt(completeSpecJson(), process.cwd());
	const bound = measureSpecPrompt(completeSpecJson(), process.cwd(), 'a'.repeat(64));
	assert.equal(bound.fits, true);
	assert.ok(bound.byteCount > plain.byteCount);
	assert.ok(measureSpecPrompt(completeSpecJson({ goal: 'é'.repeat(PROMPT_MAX_BYTES) }), process.cwd()).byteCount > PROMPT_MAX_BYTES);
});
