import assert from 'node:assert/strict';
import test from 'node:test';
import { completeSpecJson } from '../testing/cli-test-support.ts';
import { validateProposalCompatibility } from './specification.ts';
import { PROMPT_MAX_BYTES } from '../policy/review-input-budget.ts';

test('@ac AC-03 @case AC-03.1 oversized specifier patch is rejected without mutating the draft', () => {
	const draft = completeSpecJson();
	assert.throws(() => validateProposalCompatibility(draft, {
		patch: [
			{ field: 'goal', operation: 'set', value: 's'.repeat(65_052) },
			{ field: 'acceptanceCriteria', operation: 'set', value: ['AC-01: ' + 'a'.repeat(16_300)] },
		], questions: [],
	}, process.cwd()), error =>
		error.code === 'INPUT_OVERSIZED' &&
		error.metadata.maxBytes === PROMPT_MAX_BYTES &&
		error.metadata.byteCount > PROMPT_MAX_BYTES);
	assert.equal(draft.goal, 'Ship the slice');
});

test('@ac AC-03 @case AC-03.2 fitting specifier patch returns the revised goal', () => {
	const result = validateProposalCompatibility(completeSpecJson(), {
		patch: [{ field: 'goal', operation: 'set', value: 'Ship the slice today' }], questions: [],
	}, process.cwd());
	assert.equal(result.revisedDraft.goal, 'Ship the slice today');
});
