import assert from 'node:assert/strict';
import test from 'node:test';
import { VerificationPreparationSchema } from './verification-preparation-schema.ts';
import { computePreparationPolicyHash, selectPreparationPlan } from './verification-preparation.ts';

const prerequisite = {
	id: 'setup', targetPackages: ['packages/app'], packagePath: 'packages/app',
	argv: ['node', '--version'], outputPathPrefixes: ['generated'], requiredOutputs: ['generated/ok'],
	runtimePaths: ['/usr/bin'], dependencyPaths: ['node_modules'],
};
const config = (extra = {}) => ({ builds: [], prerequisites: [{ ...prerequisite, ...extra }] });

test('@ac AC-03 @case AC-03.1 rejects absolute and parent writable paths naming the field', () => {
	for (const writablePaths of [['/tmp/x'], ['../x'], ['a/../x']]) {
		const result = VerificationPreparationSchema.safeParse(config({ writablePaths }));
		assert.equal(result.success, false);
		assert.match(result.error.issues[0].message, /writablePaths/);
	}
	assert.equal(VerificationPreparationSchema.safeParse(config({ writablePaths: ['node_modules/.vite'] })).success, true);
});

test('@ac AC-03 @case AC-03.2 a changed writablePaths changes the policy hash and selection hash', () => {
	const a = config({ writablePaths: ['node_modules/.vite'] });
	const b = config({ writablePaths: ['node_modules/.vite', 'node_modules/.vite-temp'] });
	assert.notEqual(computePreparationPolicyHash(a), computePreparationPolicyHash(b));
	assert.notEqual(selectPreparationPlan(a, ['packages/app']).selectionHash, selectPreparationPlan(b, ['packages/app']).selectionHash);
});

test('@ac AC-03 @case AC-03.3 absent or empty writablePaths keep the existing hash', () => {
	const base = computePreparationPolicyHash(config());
	assert.equal(computePreparationPolicyHash(config({ writablePaths: [] })), base);
	assert.equal(computePreparationPolicyHash(config({ writablePaths: undefined })), base);
});
