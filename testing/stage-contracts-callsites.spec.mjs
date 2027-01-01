import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);

/** Returns descriptions of call sites that hand-build a value a producer must supply. */
export function findCallSiteViolations(source) {
	const found = [];
	for (const match of source.matchAll(/runIsolatedPrerequisite\(\{[^}]*?timeoutMs:\s*([A-Za-z_$][\w$.]*)/gu)) {
		const name = match[1];
		if (!new RegExp(`\\b${name.replace(/[$.]/gu, '\\$&')}\\s*=\\s*clampPreparationTimeout\\(`, 'u').test(source)) {
			found.push(`runIsolatedPrerequisite timeout '${name}' is not the result of clampPreparationTimeout`);
		}
	}
	for (const match of source.matchAll(/qaDispatchIntent\(\s*[^,()]+,\s*[^,()]+,\s*([A-Za-z_$][\w$.]*)\s*,/gu)) {
		const name = match[1];
		const bound = new RegExp(`\\b${name.replace(/\./gu, '\\.')}\\s*=\\s*(?:effectiveQaGeneration|adapter\\.resolveEffectiveGeneration)\\(`, 'u');
		if (!bound.test(source)) found.push(`qaDispatchIntent generation '${name}' does not come from resolveEffectiveGeneration`);
	}
	return found;
}

/** @ac AC-06 */
test('the production tree builds timeouts and QA generations only through their producers', () => {
	const files = execFileSync('git', ['ls-files', '--', '*.ts'], { cwd: root, encoding: 'utf8' }).split('\n')
		.filter(file => file && !file.startsWith('tools/') && !/\.spec\.|\.d\.ts$/u.test(file) && !file.startsWith('testing/'));
	const violations = files.flatMap(file => findCallSiteViolations(fs.readFileSync(new URL(file, root), 'utf8'))
		.map(message => `${file}: ${message}`));
	assert.deepEqual(violations, []); // AC-06.1
});

test('a caller that hand-builds a timeout is flagged', () => {
	const source = 'const t = input.timeoutMs;\nrunIsolatedPrerequisite({ worktreeDir, step, timeoutMs: t });';
	assert.equal(findCallSiteViolations(source).length, 1); // AC-06.2
	const good = 'const t = clampPreparationTimeout(x, y);\nrunIsolatedPrerequisite({ worktreeDir, step, timeoutMs: t });';
	assert.deepEqual(findCallSiteViolations(good), []);
});

test('a QA reservation without resolveEffectiveGeneration is flagged', () => {
	const bad = 'qaDispatchIntent(runId, key, snapshot.activeGeneration, limits);';
	assert.equal(findCallSiteViolations(bad).length, 1); // AC-06.3
	const good = 'const gen = effectiveQaGeneration(a, b, c, d);\nqaDispatchIntent(runId, key, gen, limits);';
	assert.deepEqual(findCallSiteViolations(good), []);
});
