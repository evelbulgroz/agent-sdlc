import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { implementationRouteFixture, makeTempDir, writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { sha256 } from './contracts.ts';
import { resolvePinnedAuthorization } from './pinned-authorization.ts';

function root(t) {
	const dir = makeTempDir('pinned-authorization-card');
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function selected(capability, taskManifestHash = 'e'.repeat(64)) {
	const selection = { schemaVersion: '1.0.0', routeId: capability.routeId, capabilityDigest: sha256(capability), taskManifestHash };
	return {
		runId: '2026-12-01-card', runtimeRevision: 1, approvedSpecHash: 'b'.repeat(64),
		taskManifestHash, implementationSelectionHash: sha256(selection),
	};
}

test('a route without hostPreflight adds no key to the authorization card', t => {
	const dir = root(t);
	const route = implementationRouteFixture();
	writeSyntheticHostProfile(dir, { schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [route] } });
	const { card } = resolvePinnedAuthorization(dir, selected(route), route.routeId);
	assert.equal(Object.hasOwn(card, 'hostPreflight'), false);
	assert.equal(JSON.stringify(card).includes('SUPER_SECRET_VALUE'), false);
});

test('the card shows host preflight names and a later value change fails selection', t => {
	const dir = root(t);
	const route = { ...implementationRouteFixture(), hostPreflight: { timeoutMs: 30_000, passEnv: ['HOME', 'NPM_CONFIG_CACHE'] } };
	writeSyntheticHostProfile(dir, { schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [route] } });
	process.env.SUPER_SECRET_VALUE = 'super-secret-value';
	const state = selected(route);
	const { card } = resolvePinnedAuthorization(dir, state, route.routeId);
	assert.deepEqual(card.hostPreflight, { timeoutMs: 30_000, passEnv: ['HOME', 'NPM_CONFIG_CACHE'] });
	assert.equal(JSON.stringify(card).includes('super-secret-value'), false);
	writeSyntheticHostProfile(dir, { schemaVersion: '1.7.0', implementationRoutes: { schemaVersion: '1.0.0', routes: [
		{ ...route, hostPreflight: { timeoutMs: 30_001, passEnv: ['HOME', 'NPM_CONFIG_CACHE'] } },
	] } });
	assert.throws(() => resolvePinnedAuthorization(dir, state, route.routeId),
		error => error.code === 'AUTHORIZATION_INVALID' && error.metadata.reason === 'IMPLEMENTATION_ROUTE_SELECTION_CHANGED');
});
