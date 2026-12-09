import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_FORBIDDEN_FLAGS, validateHostInvocation } from './host-invocation-schema.ts';

function invocation() {
	return {
		schemaVersion: '1.0.0', executable: true, packetConsumed: true, exitCode: 3,
		argv: ['pnpm', 'run', 'agent:sdlc', '--', 'resume', '--run', '2026-11-01-repair', '--response-file', '{response-file}', '--json'],
		forbiddenFlags: HOST_FORBIDDEN_FLAGS, retry: { allowed: false, maxAdditionalInvocations: 0 },
		responseDocument: {
			schemaVersion: '1.0.0', interruptId: 'repair-2026-11-01-repair',
			bindingHash: 'a'.repeat(64), action: null,
		},
		responseSlots: { field: 'action', choices: ['approve-preflight-repair', 'stop'] },
	};
}

test('@ac AC-01 @case AC-01.1 accepts a distinct hash-bound preflight response card', () => {
	assert.deepEqual(validateHostInvocation(invocation()).responseSlots.choices, ['approve-preflight-repair', 'stop']);
});

test('@ac AC-02 @case AC-02.4 rejects malformed, mixed, and prefilled repair cards', () => {
	for (const change of [
		{ responseSlots: { field: 'action', choices: ['approve-preflight-repair', 'approve-correction', 'stop'] } },
		{ responseSlots: { field: 'action', choices: ['stop', 'approve-preflight-repair'] } },
		{ responseDocument: { ...invocation().responseDocument, bindingHash: 'bad' } },
		{ responseDocument: { ...invocation().responseDocument, action: 'approve-preflight-repair' } },
		{ responseDocument: { ...invocation().responseDocument, extra: true } },
	]) assert.throws(() => validateHostInvocation({ ...invocation(), ...change }));
});
