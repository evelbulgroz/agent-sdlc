import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTaskFailureMessage } from './evidence-failure-message.ts';

test('@ac AC-02 @case AC-02.1 no evidence summary keeps the current parenthesis', () => {
	assert.equal(
		formatTaskFailureMessage('task-1', { failureReason: 'evidence-failed', lastSummary: 'candidate' }),
		"Implementer failed for task task-1: evidence-failed (implementer's last message: candidate)",
	);
});

test('@ac AC-02 @case AC-02.2 both fields place the summary before the parenthesis', () => {
	assert.equal(
		formatTaskFailureMessage('task-1', {
			failureReason: 'evidence-failed',
			evidenceSummary: 'ac-coverage failed',
			lastSummary: 'candidate',
		}),
		"Implementer failed for task task-1: evidence-failed. ac-coverage failed (implementer's last message: candidate)",
	);
});

test('@ac AC-02 @case AC-02.3 evidence summary without a last summary has no parenthesis', () => {
	assert.equal(
		formatTaskFailureMessage('task-1', { failureReason: 'evidence-failed', evidenceSummary: 'ac-coverage failed' }),
		'Implementer failed for task task-1: evidence-failed. ac-coverage failed',
	);
});
