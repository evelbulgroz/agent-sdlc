import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope } from '../policy/authorization.ts';
import { validateRunAuthorization } from '../policy/contracts.ts';
import { implementationRouteFixture, makeTempDir, writeSyntheticHostProfile } from '../testing/shell-driver-support.ts';
import { sha256 } from '../policy/contracts.ts';
import { assertImplementationApprovalWithinCapability, resolveImplementationRouteCapability } from './implementation-route-capability.ts';
import { loadHostProfile } from './host-profile.ts';

function fixture(t) {
	const rootDir = makeTempDir('host-implementation-routes');
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	return rootDir;
}

function writeRoutes(rootDir, routes, { hostVersion = '1.7.0', routeVersion = '1.0.0' } = {}) {
	writeSyntheticHostProfile(rootDir, { schemaVersion: hostVersion, implementationRoutes: { schemaVersion: routeVersion, routes } });
}

test('only the selected local route capability can bound a pinned approval', t => {
	const rootDir = fixture(t);
	const route = implementationRouteFixture();
	assert.throws(() => resolveImplementationRouteCapability(rootDir, route.routeId),
		error => error.metadata.reason === 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED');
	writeRoutes(rootDir, [route]);
	const capability = resolveImplementationRouteCapability(rootDir, route.routeId);
	assert.deepEqual(capability, route);
	assert.throws(() => resolveImplementationRouteCapability(rootDir, 'another-route'),
		error => error.metadata.reason === 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED');
	assert.throws(() => resolveImplementationRouteCapability(rootDir, ''), { code: 'INVALID_INPUT' });
	assert.throws(() => resolveImplementationRouteCapability(rootDir, route.routeId.toUpperCase()),
		error => error.metadata.reason === 'IMPLEMENTATION_ROUTE_NOT_CONFIGURED');

	const approval = {
		...createDefaultAuthorizationEnvelope({
			runId: '2026-12-01-route-approval', approvedSpecHash: 'b'.repeat(64), baseCommitSha: 'c'.repeat(40),
			repositoryId: 'fixture-repo', allowedPackages: ['src'], allowedPathPrefixes: ['src'], rootDir,
		}),
		schemaVersion: '2.0.0', implementationRouteId: route.routeId, implementationTransport: 'cli-segment',
		implementationCredentialMode: 'dedicated-api-key', implementationCostCeilingMicrousd: 24_000,
		implementationDataScope: {
			readablePaths: ['src/a.ts'], artifacts: [{ kind: 'approved-spec', digest: 'd'.repeat(64) }],
			checks: [{ checkId: 'unit', maxOutputBytes: 128 }],
		},
	};
	assert.doesNotThrow(() => assertImplementationApprovalWithinCapability(validateRunAuthorization(approval), capability));
	assert.doesNotThrow(() => assertImplementationApprovalWithinCapability(validateRunAuthorization({
		...approval, implementationDataScope: { readablePaths: [], artifacts: [], checks: [] },
	}), capability));
	for (const change of [
		{ implementationRouteId: 'another-route' }, { implementationTransport: 'api-call' },
		{ implementationCostCeilingMicrousd: 25_001 },
		...[
			{ readablePaths: ['src/a.ts.bak'] }, { artifacts: [{ kind: 'unapproved-artifact', digest: 'd'.repeat(64) }] },
			{ checks: [{ checkId: 'unit', maxOutputBytes: 513 }] }, { checks: [{ checkId: 'other', maxOutputBytes: 1 }] },
		].map(extra => ({ implementationDataScope: { ...approval.implementationDataScope, ...extra } })),
	]) {
		assert.throws(() => assertImplementationApprovalWithinCapability(validateRunAuthorization({ ...approval, ...change }), capability),
			error => error.metadata.reason === 'IMPLEMENTATION_ROUTE_SCOPE_EXCEEDED');
	}
});

test('host route records reject ambiguous, unversioned, unsafe, and open-ended configuration', t => {
	const rootDir = fixture(t);
	const route = implementationRouteFixture();
	const hostError = error => error.code === 'INVALID_INPUT' && error.message.startsWith('HOST_PROFILE_INVALID');
	for (const [routes, versions] of [
		[[route], { hostVersion: '1.6.0' }], [[route], { routeVersion: '2.0.0' }], [[], {}], [null, {}],
		[[route, { ...route, profile: 'another-implementer' }], {}],
		...[
			{ profile: 'agent-sdlc-default' }, { profile: 'critic-review' }, { runtimeDigest: 'missing' },
			{ credential: { ...route.credential, secret: 'literal-not-permitted' } }, { argv: ['vendor-cli'] },
			{ dataScope: { ...route.dataScope, readablePaths: ['src/*'] } },
			{ dataScope: { ...route.dataScope, readablePaths: ['src/.env'] } },
		].map(change => [[{ ...route, ...change }], {}]),
	]) {
		writeRoutes(rootDir, routes, versions);
		assert.throws(() => loadHostProfile(rootDir), hostError);
	}
	writeSyntheticHostProfile(rootDir, {
		schemaVersion: '1.7.0', policy: { secretPaths: ['src/'] },
		implementationRoutes: { schemaVersion: '1.0.0', routes: [route] },
	});
	assert.throws(() => loadHostProfile(rootDir), /includes a secret or excluded path/);

	const hostRoot = path.join(rootDir, 'host');
	const outside = path.join(rootDir, 'external');
	fs.mkdirSync(hostRoot);
	fs.mkdirSync(outside);
	fs.symlinkSync(outside, path.join(hostRoot, 'src'));
	writeRoutes(hostRoot, [route]);
	assert.throws(() => loadHostProfile(hostRoot), /escapes rootDir via symlink/);
});

test('an absent hostPreflight stays absent and keeps the capability digest', t => {
	const rootDir = fixture(t);
	const route = implementationRouteFixture();
	writeRoutes(rootDir, [route]);
	const capability = resolveImplementationRouteCapability(rootDir, route.routeId);
	assert.equal(Object.hasOwn(capability, 'hostPreflight'), false);
	assert.equal(sha256(capability), sha256(route));
	const opted = { ...route, hostPreflight: { timeoutMs: 1000, passEnv: [] } };
	writeRoutes(rootDir, [opted]);
	assert.deepEqual(resolveImplementationRouteCapability(rootDir, route.routeId).hostPreflight, { timeoutMs: 1000, passEnv: [] });
	writeRoutes(rootDir, [{ ...route, hostPreflight: { timeoutMs: 1_800_000, passEnv: ['HOME'] } }]);
	assert.deepEqual(resolveImplementationRouteCapability(rootDir, route.routeId).hostPreflight.passEnv, ['HOME']);
});

test('hostPreflight rejects unknown keys, denied names, and timeouts outside 1000 to 1800000', t => {
	const rootDir = fixture(t);
	const route = implementationRouteFixture();
	const hostError = error => error.code === 'INVALID_INPUT' && error.message.includes('HOST_PROFILE_INVALID') && error.message.includes('hostPreflight');
	for (const hostPreflight of [
		{ timeoutMs: 999, passEnv: [] }, { timeoutMs: 1_800_001, passEnv: [] }, { timeoutMs: 1000.5, passEnv: [] },
		{ timeoutMs: 1000, passEnv: [], extra: true }, { timeoutMs: 1000, passEnv: ['PATH'] },
		{ timeoutMs: 1000, passEnv: ['CI'] }, { timeoutMs: 1000, passEnv: ['LANG'] }, { timeoutMs: 1000, passEnv: ['TMPDIR'] },
		{ timeoutMs: 1000, passEnv: ['CODEX_TOKEN'] }, { timeoutMs: 1000, passEnv: ['VENDOR_API_KEY'] },
		{ timeoutMs: 1000, passEnv: ['HOME', 'HOME'] }, { timeoutMs: 1000, passEnv: ['ZED', 'HOME'] },
		{ timeoutMs: 1000, passEnv: Array.from({ length: 33 }, (_, index) => `VAR_${String(index).padStart(2, '0')}`) },
	]) {
		writeRoutes(rootDir, [{ ...route, hostPreflight }]);
		assert.throws(() => loadHostProfile(rootDir), hostError, JSON.stringify(hostPreflight));
	}
});
