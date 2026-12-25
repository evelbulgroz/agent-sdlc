import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveCommandPolicy } from '../host/command-policy.ts';
import { ImplementationRoutesSchema } from '../host/implementation-route-schema.ts';
import { implementationRouteFixture } from '../testing/shell-driver-support.ts';
import { resolveFrozenRouteChecks } from './frozen-route-checks.ts';

const checkId = 'unit';
const argv = ['pnpm', '--filter', '@fixture/src', 'run', 'test'];
const packagePath = 'packages/src';
const reason = expected => error => error.metadata?.reason === expected;
const parse = route => ImplementationRoutesSchema.parse({ schemaVersion: '1.0.0', routes: [route] }).routes[0];

function fixture(command = argv) {
	const capability = parse({ ...implementationRouteFixture(), checkCommands: [{ checkId, argv: command }] });
	const approval = {
		implementationRouteId: capability.routeId, implementationTransport: capability.transport,
		implementationCredentialMode: capability.credential.mode, implementationCostCeilingMicrousd: 100,
		implementationDataScope: { readablePaths: [], artifacts: [], checks: [{ checkId, maxOutputBytes: 128 }] },
		allowedPackages: [packagePath, 'packages/other'],
		allowedOperations: { runAllowlistedCommands: true },
		candidateWorkspace: [{ path: packagePath, packageId: '@fixture/src' }, { path: 'packages/other', packageId: '@fixture/other' }],
	};
	const tasks = [{ taskId: 'fixture-task', targetPackage: packagePath, implementation: { checkIds: [checkId] } }];
	const qualify = ({ route = capability, auth = approval, planned = tasks, policy } = {}) =>
		resolveFrozenRouteChecks(route, resolveCommandPolicy(policy), auth, planned);
	return { capability, approval, tasks, qualify };
}

test('resolves an approved named check to exact argv and the narrower operator output limit', () => {
	const { qualify } = fixture();
	assert.deepEqual([...qualify()], [[checkId, { argv, maxOutputBytes: 128 }]]);
	const byPath = ['pnpm', '--filter', `./${packagePath}`, 'test'];
	assert.deepEqual(fixture(byPath).qualify().get(checkId), { argv: byPath, maxOutputBytes: 128 });
});

test('refuses missing registrations, excess output limits, and absent check authority', () => {
	const { capability, approval, qualify } = fixture();
	const { checkCommands, ...previewOnly } = capability;
	assert.throws(() => qualify({ route: previewOnly }), reason('CHECK_NOT_REGISTERED'));
	assert.throws(() => qualify({ auth: { ...approval, allowedOperations: { runAllowlistedCommands: false } } }),
		reason('CHECK_EXECUTION_NOT_AUTHORIZED'));
	for (const [checks, expected] of [[[], 'CHECK_NOT_APPROVED'],
		[[{ checkId, maxOutputBytes: 513 }], 'IMPLEMENTATION_ROUTE_SCOPE_EXCEEDED']]) {
		assert.throws(() => qualify({ auth: { ...approval, implementationDataScope: { ...approval.implementationDataScope, checks } } }),
			reason(expected));
	}
});

test('rejects a package selector outside the exact frozen task scope even if another task can use it', () => {
	const { approval, tasks, qualify } = fixture();
	const otherTask = { ...tasks[0], taskId: 'other-task', targetPackage: 'packages/other' };
	assert.throws(() => qualify({ planned: [...tasks, otherTask] }), error =>
		error.metadata?.reason === 'CHECK_PACKAGE_MISMATCH' && error.metadata?.taskId === 'other-task');
	assert.throws(() => qualify({ auth: { ...approval, candidateWorkspace: undefined } }), reason('CHECK_PACKAGE_MISMATCH'));
	for (const selector of ['@fixture/*', '../src', './packages/*']) {
		assert.throws(() => fixture(['pnpm', '--filter', selector, 'test']).qualify(), reason('CHECK_PACKAGE_MISMATCH'));
	}
	const globPath = 'packages/{src,other}';
	assert.throws(() => fixture(['pnpm', '--filter', `./${globPath}`, 'test']).qualify({
		planned: [{ ...tasks[0], targetPackage: globPath }], auth: { ...approval, allowedPackages: [globPath] },
	}), reason('CHECK_PACKAGE_MISMATCH'));
});

test('requires the existing command allowlist and an exact configured repository script', () => {
	const command = ['pnpm', 'run', 'check:boundary', '--json'];
	const qualify = fixture(command).qualify;
	assert.throws(() => qualify(), reason('CHECK_COMMAND_NOT_ALLOWED'));
	assert.throws(() => qualify({ policy: { commandPolicy: { repositoryScripts: [command.slice(0, -1)] } } }),
		reason('CHECK_COMMAND_NOT_ALLOWED'));
	assert.deepEqual(qualify({ policy: { commandPolicy: { repositoryScripts: [command] } } }).get(checkId).argv, command);
	const disallowed = [...command, 'unsafe;arg'];
	assert.throws(() => fixture(disallowed).qualify({ policy: { commandPolicy: { repositoryScripts: [disallowed] } } }),
		reason('CHECK_COMMAND_NOT_ALLOWED'));
});

test('host registrations are closed, uniquely named, bounded, and tied to the route scope', () => {
	const capability = implementationRouteFixture();
	for (const checkCommands of [
		null, [], [{ checkId: 'other', argv }], [{ checkId, argv }, { checkId, argv }],
		[{ checkId, argv, cwd: '/tmp' }], [{ checkId, argv: [] }], [{ checkId, argv: ['sh', '-c', 'test'] }],
		[{ checkId, argv: ['pnpm', 'run', 'test\nunit'] }], [{ checkId, argv: ['pnpm', ...Array(32).fill('arg')] }],
	]) assert.throws(() => parse({ ...capability, checkCommands }));
});
