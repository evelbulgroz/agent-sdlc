import assert from 'node:assert/strict';

export function assertCriticFailureCause(store, runId) {
	const [cause] = store.listDiagnostics(runId, 'pinned-slice-qa-critic-unavailable');
	assert.ok(cause?.payload.cause && cause.payload.code && cause.payload.operationId, 'the critic failure persists code, cause and operation id');
}

export function assertResumeReusesReservedQa(store, runId, expectedReservations) {
	const reservations = store.quality.getBudget(runId).reservations
		.filter(item => store.quality.getQaDispatchIntent(runId, item.operationId));
	assert.equal(reservations.length, expectedReservations, 'a resume reuses reserved QA operations');
	const reserved = store.quality.getQaDispatchIntent(runId, reservations[0].operationId).governorOperationId;
	const dispatched = store.listEvents(runId).filter(event => event.payload.kind === 'pinned-slice-qa-dispatch');
	assert.deepEqual(dispatched.map(event => event.payload.operationId), [reserved]);
	assert.match(reserved, /:critic:qa:[a-f0-9]+:g0$/u);
}
