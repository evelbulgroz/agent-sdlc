import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { verifyPinnedTaskCommand } from '../workflow/pinned-task-verification.ts';
import { executePinnedTaskSegment } from '../workflow/task-segment-handoff.ts';
import { readSegmentVerificationInput } from '../workflow/task-segment-verification-input.ts';
import { registerCliTaskFixture, verificationPlan } from './registered-cli-bridge-fixture.mjs';

export async function verifyTaskSegmentHandoff(t, input, previous, file, scenario) {
	const { active, runtime, store, db, treeSha, binding, registered } = await registerCliTaskFixture(t, input, previous);
	const { rootDir } = input;
	const { taskId, attemptId, operationId } = binding;
	const empty = scenario === 'empty';
	const closed = scenario !== 'wrong-drain' && scenario !== 'lost';
	let inspected;
	let launched = 0;
	const createGovernor = ({ authorizeTask, authorizeRecovery, bridge }) => ({
		async executeTaskSegment(request, signal) {
			const [event] = store.listEvents(active.runId).filter(({ causalId }) => causalId === `registered-segment:${operationId}`);
			assert.equal(event.eventType, 'MODEL_OPERATION_REQUESTED');
			assert.equal(JSON.stringify(event.payload).includes('Visible values'), false);
			assert.match(request.prompt, /Visible values/);
			const brief = JSON.parse(request.prompt.slice(request.prompt.lastIndexOf('\n') + 1));
			assert.deepEqual(brief.specification.verificationPlan, verificationPlan);
			assert.equal(authorizeTask(registered, { ...request, prompt: 'different' }), false);
			assert.equal(authorizeTask({ ...registered, routeId: 'other' }, request), false);
			assert.equal(authorizeRecovery(request.implementationBindingRef, operationId), false);
			await assert.rejects(bridge.connect(request.lease, 2, signal), { code: 'OPERATION_NOT_PERMITTED' });
			assert.equal(authorizeTask(registered, request), true);
			assert.equal(authorizeTask(registered, request), false);
			launched += 1;
			if (scenario === 'lost') throw new Error('injected governor interruption');
			const { url, token } = await bridge.connect(request.lease, 2, signal);
			if (!empty) {
				const response = await fetch(url, {
					method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
					body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
						name: 'propose_edit', arguments: { expectedRevision: { sequence: 0, treeSha },
							path: file, expectedBlob: null, content: 'export const acceptedCandidate = true;\n' },
					} }),
				});
				const published = await response.json();
				assert.equal(JSON.parse(published.result.content[0].text).proposed.sequence, 1);
			}
			const ack = await bridge.revokeAndDrain(request.lease, signal);
			inspected = {
				schemaVersion: '1.0.0', runId: active.runId, taskId, operationId, attemptId,
				candidateRevision: request.lease.initialRevision, transport: 'cli-segment',
				requestedRouteId: registered.routeId, actualRouteId: registered.routeId,
				status: 'completed', reason: 'completed', synthetic: true, quiescent: true, financialHoldMicrousd: 0, reservationMicrousd: 60, startedAtMs: 1,
				identity: { canonicalVendor: 'openai', model: 'fixture-model', modelCoverage: 'complete' },
				usage: { kind: 'complete', estimateMicrousd: 10 },
				closure: { bridge: scenario === 'wrong-drain' ? { ...ack, fenceSequence: 10 } : ack, processDigest: 'a'.repeat(64) },
			};
			return { ...inspected, proposal: { kind: 'complete', summary: 'Updated the fixture.' } };
		},
		async inspectImplementationOperation(ref, id) {
			assert.equal(ref.runId, active.runId);
			assert.equal(id, operationId);
			assert.equal(authorizeRecovery(ref, 'other'), false);
			assert.equal(authorizeRecovery(ref, id), true);
			return inspected;
		},
	});
	const execute = () => executePinnedTaskSegment(runtime(store), active, {
		...binding, createGovernor, signal: new AbortController().signal,
		checkRunner: async () => assert.fail('No command requested by the offline governor fixture'),
	});
	if (closed) {
		const result = await execute();
		assert.equal(result.candidate.sequence, empty ? 0 : 1);
		assert.equal(result.action.summary, 'Updated the fixture.');
		assert.equal(result.evidence.proposal, undefined);
		const reopened = new RuntimeStore(db);
		t.after(() => reopened.close());
		const read = () => readSegmentVerificationInput(runtime(reopened), active, operationId);
		const verification = read();
		assert.deepEqual(verification.receipt.candidate, result.candidate);
		assert.equal(store.getTaskPlan(active.runId).tasks[0].status, 'in_progress');
		assert.equal(store.quality.getCurrentTaskRevision(active.runId, taskId), null);
		assert.throws(() => readSegmentVerificationInput(runtime(reopened), active, 'missing-operation'), { code: 'OPERATION_NOT_PERMITTED' });
		if (empty) {
			assert.deepEqual(verification.receipt.changedPaths, []);
			assert.deepEqual(verification.retainedEdits, []);
			assert.equal(verification.patch.length, 0);
		} else {
			assert.deepEqual(verification.receipt.changedPaths, [file]);
			assert.match(verification.patch.toString(), /^\+export const acceptedCandidate = true;$/m);
			assert.equal(verification.retainedEdits.length, 1);
			assert.deepEqual(verification.retainedEdits[0].origin, { kind: 'model', operationId, attemptId });
			const mutate = store.database.prepare('UPDATE implementation_candidate_revisions SET postimage = ? WHERE run_id = ? AND attempt_id = ? AND sequence = 1');
			mutate.run('a'.repeat(40), active.runId, attemptId);
			try { assert.throws(read, { code: 'OPERATION_NOT_PERMITTED' }); }
			finally { mutate.run(verification.retainedEdits[0].blobSha, active.runId, attemptId); }
		}
		await verifyIndependentCommand(scenario, { store, reopened, runtime, active, operationId, taskId, file, empty });
	} else if (scenario === 'lost') {
		await assert.rejects(execute(), /injected governor interruption/);
		assert.equal(readTaskSegmentLease(rootDir, active.runId).status, 'open');
	} else {
		await assert.rejects(execute(), { code: 'OPERATION_NOT_PERMITTED' });
	}
	if (!closed) {
		assert.throws(() => readSegmentVerificationInput(runtime(store), active, operationId), { code: 'OPERATION_NOT_PERMITTED' });
		await assert.rejects(verifyPinnedTaskCommand(runtime(store), active, operationId,
			async () => assert.fail('Unclosed segment must not run a command'), new AbortController().signal), { code: 'OPERATION_NOT_PERMITTED' });
	}
	assert.equal(fs.existsSync(path.join(rootDir, file)), false);
	await assert.rejects(execute(), { code: 'OPERATION_NOT_PERMITTED' });
	assert.equal(launched, 1);
}

async function verifyIndependentCommand(scenario, { store, reopened, runtime, active, operationId, taskId, file, empty }) {
	const verify = (db, runner, signal = new AbortController().signal) =>
		verifyPinnedTaskCommand(runtime(db), active, operationId, runner, signal);
	await assert.rejects(verify(store, undefined), { code: 'OPERATION_NOT_PERMITTED' });
	assert.equal(store.quality.getBudget(active.runId), null);
	let directory;
	let calls = 0;
	const cancel = new AbortController();
	const runner = async ({ argv, snapshotDirectory, readOnlySource, maxOutputBytes, timeoutMs, signal }) => {
		directory = snapshotDirectory;
		calls += 1;
		const plan = store.getTaskPlan(active.runId);
		assert.deepEqual(argv, plan.tasks[0].verificationCommand);
		assert.equal(readOnlySource, true);
		assert.equal(maxOutputBytes, 512);
		assert.ok(timeoutMs > 0 && timeoutMs <= 30_000);
		assert.equal(signal.aborted, false);
		assert.equal(fs.existsSync(path.join(directory, '.git')), false);
		const source = path.join(directory, file);
		if (empty) assert.equal(fs.existsSync(source), false);
		else assert.equal(fs.readFileSync(source, 'utf8'), 'export const acceptedCandidate = true;\n');
		const budget = reopened.quality.getBudget(active.runId);
		assert.equal(budget.counters.executionInvocations, 1);
		assert.equal(budget.reservations[0].status, 'reserved');
		await assert.rejects(verify(reopened, () => assert.fail('Concurrent verification must not run')), { code: 'OPERATION_NOT_PERMITTED' });
		if (scenario === 'aborted-check') cancel.abort();
		return { exitCode: scenario === 'failed-check' ? 1 : 0, output: 'isolated command output' };
	};
	if (scenario === 'failed-check' || scenario === 'aborted-check') {
		await assert.rejects(verify(store, runner, cancel.signal), { code: 'TASK_EXECUTION_FAILED' });
		await assert.rejects(verify(reopened, runner), { code: 'OPERATION_NOT_PERMITTED' });
	} else {
		const { receiptHash, receipt } = await verify(store, runner);
		assert.deepEqual(reopened.quality.getVerificationReceipt(active.runId, receiptHash), receipt);
		assert.equal(receipt.status, 'passed');
		assert.deepEqual(await verify(reopened, runner), { receiptHash, receipt });
	}
	assert.equal(calls, 1);
	assert.equal(fs.existsSync(directory), false);
	const budget = reopened.quality.getBudget(active.runId);
	assert.equal(budget.reservations[0].status, scenario === 'aborted-check' ? 'interrupted' : 'consumed');
	assert.equal(store.getTaskPlan(active.runId).tasks[0].status, 'in_progress');
	assert.equal(store.quality.getCurrentTaskRevision(active.runId, taskId), null);
}
