import assert from 'node:assert/strict';
import { assertNativeNamedCheck } from './pinned-preflight-fixture.mjs';

export function fakePinnedShellSegment({ authorizeTask, authorizeRecovery, bridge }, fixture) {
	let recorded;
	return {
		async executeTaskSegment(request, signal) {
			const { lease, implementationBindingRef } = request;
			const { registered, file, evidenceTestFile, testSource, native, interrupted } = fixture;
			assert.equal(authorizeTask(registered, request), true);
			const { url, token } = await bridge.connect(lease, native ? 3 : 2, signal);
			const initial = JSON.parse(/Initial candidate revision: (.+)/u.exec(request.prompt)[1]);
			const edit = async (target, content, expectedRevision) => {
				const reply = await fetch(url, {
					method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
					body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
						name: 'propose_edit', arguments: { expectedRevision, path: target, expectedBlob: null, content },
					} }),
				});
				return JSON.parse((await reply.json()).result.content[0].text).proposed;
			};
			const candidate = await edit(file, 'export const graphCandidate = true;\n', initial);
			assert.equal(candidate.sequence, 1);
			if (evidenceTestFile) {
				const revision = await edit(evidenceTestFile, testSource, candidate);
				assert.equal(revision.sequence, 2);
				if (native) await assertNativeNamedCheck({ url, token, revision });
			}
			if (interrupted) throw new Error('injected loss before governor closure');
			const acknowledgement = await bridge.revokeAndDrain(lease, signal);
			recorded = {
				schemaVersion: '1.0.0', runId: lease.runId, taskId: lease.taskId, operationId: lease.operationId, attemptId: lease.attemptId,
				candidateRevision: lease.initialRevision, transport: 'cli-segment',
				requestedRouteId: registered.routeId, actualRouteId: registered.routeId,
				status: 'completed', reason: 'completed', synthetic: true, quiescent: true, financialHoldMicrousd: 0, reservationMicrousd: 60, startedAtMs: 1,
				identity: { canonicalVendor: 'openai', model: 'fixture-model', modelCoverage: 'complete' },
				usage: { kind: 'complete', estimateMicrousd: 10 },
				closure: { bridge: acknowledgement, processDigest: 'a'.repeat(64) },
			};
			assert.equal(authorizeRecovery(implementationBindingRef, lease.operationId), false);
			return { ...recorded, proposal: { kind: 'complete', summary: 'Updated fixture candidate.' } };
		},
		async inspectImplementationOperation(ref, id) {
			assert.equal(authorizeRecovery(ref, id), true);
			return recorded;
		},
	};
}
