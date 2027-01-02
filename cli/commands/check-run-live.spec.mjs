import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { liveCheckRunDeps } from './check-run-live.ts';

function host(pinned) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-run-live-'));
	fs.mkdirSync(path.join(root, '.agents'));
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, 'pkg', 'pinned.txt'), 'a');
	const profile = { schemaVersion: '1.7.0', profileId: 'p', repositoryId: 'r', adapter: 'default', productEvidence: { packageRoot: 'pkg', commands: { c: {
		argv: ['node', 'x.mjs', '{reportPath}'], cwd: 'pkg', packageRoot: 'pkg', caseIdentity: 'case-file-criterion', layer: 'unit', format: 'junit',
		retries: 0, pins: [{ file: pinned }], timeoutMs: 1000 } } } };
	fs.writeFileSync(path.join(root, '.agents/sdlc-host.json'), JSON.stringify(profile));
	return root;
}

const capability = { routeId: 'r', profile: 'p', checkCommands: [], dataScope: { checks: [] } };

test('@ac AC-03 @case AC-03.9 run-less pins accept a readable pin and name an unreadable one', () => {
	const good = liveCheckRunDeps({ rootDir: host('pinned.txt') }, capability, []);
	assert.doesNotThrow(() => good.verifyPins());
	const bad = liveCheckRunDeps({ rootDir: host('missing.txt') }, capability, []);
	assert.throws(() => bad.verifyPins(), /missing\.txt/u);
});

test('@ac AC-03 @case AC-03.10 tasks that inherit earlier edits are skipped, never passed', async () => {
	const tasks = [{ taskId: 't2', targetPackage: 'p', dependsOn: ['t1'], implementation: { checkIds: ['unit'] } }];
	const deps = liveCheckRunDeps({ rootDir: host('pinned.txt') }, capability, tasks);
	const result = await deps.runNamedCheck('t2');
	assert.match(result.skipped, /INHERITED_TREE_NOT_DERIVABLE/u);
});

test('@ac AC-09 @case AC-09.2 a plan inside the canary limits needs no canary, a larger plan needs a current one', () => {
	const one = [{ taskId: 't1', targetPackage: 'p', dependsOn: [], authoredPaths: ['a'], complexityScore: 3 }];
	const slice = [{ kind: 'vertical', acceptanceCriteria: ['AC-01'] }];
	assert.deepEqual(liveCheckRunDeps({ rootDir: host('pinned.txt') }, capability, one, slice).canary(), { ok: true });
	const two = [...one, { ...one[0], taskId: 't2' }];
	const gate = liveCheckRunDeps({ rootDir: host('pinned.txt') }, capability, two, slice).canary();
	assert.equal(gate.ok, false);
	assert.match(gate.code, /CANARY_REQUIRED: missing/u);
});
