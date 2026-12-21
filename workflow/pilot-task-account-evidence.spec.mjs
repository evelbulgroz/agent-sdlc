import assert from 'node:assert/strict';
import test from 'node:test';
import { recordPilotTaskAccountEvidence } from './pilot-task-account-evidence.ts';

const observation = { model: 'served-model', bindingHash: 'a'.repeat(64) };
const op = (runId, operationId) => ({
	runId, operationId, phase: 'implementation', usageCompleteness: 'complete',
	settlementHash: 'b'.repeat(64), modelObservation: observation,
});
const source = { modelId: observation.model, observationBindingHash: observation.bindingHash,
	accountMode: 'process-api-key', credentialSource: 'codex-isolated-process-key', revision: null };
const receipt = {
	status: 'completed', armOrder: ['codex', 'api'], arms: { codex: { review: { status: 'PASS' } } },
	scopeId: 'bound-scope', manifestHash: 'c'.repeat(64), approvalHash: 'd'.repeat(64),
	ledger: { operations: [op('codex-run', 'task:one'), op('codex-run', 'task:two'), op('api-run', 'task:three')] },
};

test('retains the exact settled operation bindings without recording credential material', () => {
	const written = [];
	const refs = recordPilotTaskAccountEvidence({
		receipt, receiptHash: 'e'.repeat(64), runIds: { codex: 'codex-run', api: 'api-run' },
		read({ runId }) { return runId === 'codex-run' ? { ...source, internal: 'not-for-export' } : undefined; },
		artifactStore: { writeJson(kind, value, options) {
			assert.equal(kind, 'pilot-model-account-attestation');
			assert.deepEqual(options, { redactionStatus: 'redacted' });
			written.push(value);
			return value.operationId;
		} },
	});
	assert.deepEqual(refs, { codex: ['task:one', 'task:two'] });
	assert.equal(written[0].receiptHash, 'e'.repeat(64));
	assert.equal(written[0].observationBindingHash, observation.bindingHash);
	assert.doesNotMatch(JSON.stringify(written), /not-for-export/);
});

test('will not pin partial, altered, or unavailable ownership evidence for an arm', () => {
	const inputs = {
		receipt, receiptHash: 'e'.repeat(64), runIds: { codex: 'codex-run', api: 'api-run' },
		artifactStore: { writeJson: () => assert.fail('an incomplete arm must not write evidence') },
	};
	for (const read of [
		() => undefined,
		({ operationId }) => operationId === 'task:one' ? source : undefined,
		() => ({ ...source, observationBindingHash: 'f'.repeat(64) }),
		() => { throw new Error('fixture owner stopped'); },
	]) assert.deepEqual(recordPilotTaskAccountEvidence({ ...inputs, read }), {});
	assert.deepEqual(recordPilotTaskAccountEvidence({
		...inputs, receipt: { ...receipt, ledger: { operations: [] } }, read: () => source,
	}), {});
});
