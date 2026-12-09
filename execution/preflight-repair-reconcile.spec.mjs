import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertPreflightRepairBaseline, projectPreflightRepairTaskDelta } from './preflight-repair-reconcile.ts';

function fixture(t) {
	const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-repair-reconcile-'));
	t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
	const git = (args, opts = {}) => execFileSync('git', args, { cwd: rootDir, ...opts });
	git(['init', '--quiet']);
	git(['config', 'user.name', 'Fixture']);
	git(['config', 'user.email', 'fixture@example.invalid']);
	fs.mkdirSync(path.join(rootDir, 'pkg'));
	fs.writeFileSync(path.join(rootDir, 'pkg/a.ts'), 'a 1\n');
	fs.writeFileSync(path.join(rootDir, 'pkg/b.ts'), 'b 1\n');
	git(['add', '.']);
	git(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'base']);
	const base = String(git(['rev-parse', 'HEAD^{tree}'])).trim();
	const makeTree = (parent, changes) => {
		const index = path.join(rootDir, '.git/test-private-index');
		const env = { ...process.env, GIT_INDEX_FILE: index };
		git(['read-tree', parent], { env });
		for (const [file, content] of Object.entries(changes)) {
			const blob = String(git(['hash-object', '-w', '--stdin'], { input: content })).trim();
			git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
		}
		const tree = String(git(['write-tree'], { env })).trim();
		fs.unlinkSync(index);
		return tree;
	};
	const patch = (from, to) => git(['diff-tree', '-r', '-p', '--binary', from, to]);
	const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
	const a = makeTree(base, { 'pkg/a.ts': 'a 2\n' });
	const b = makeTree(base, { 'pkg/b.ts': 'b 2\n' });
	const failed = makeTree(a, { 'pkg/b.ts': 'b 2\n' });
	const repaired = makeTree(failed, { 'pkg/a.ts': 'a 3\n' });
	const repairPatch = patch(failed, repaired);
	const tasks = [
		{ taskId: 'owner', status: 'completed', parentTreeSha: base, targetTreeSha: a,
			patchHash: hash(patch(base, a)), authoredPaths: ['pkg/a.ts'], pathPrefixes: ['pkg'] },
		{ taskId: 'other', status: 'completed', parentTreeSha: base, targetTreeSha: b,
			patchHash: hash(patch(base, b)), authoredPaths: ['pkg/b.ts'], pathPrefixes: ['pkg'] },
	];
	const repair = { targetTreeSha: repaired, patch: repairPatch, patchHash: hash(repairPatch), changedFiles: ['pkg/a.ts'] };
	const input = { rootDir, gitCli: execFileSync, baseTreeSha: base, tasks,
		integrationOrder: ['owner', 'other'], taskId: 'owner', failedTreeSha: failed,
		repair, editablePaths: ['pkg/a.ts'] };
	return { rootDir, git, input, makeTree, patch, hash, base, failed, repaired };
}

test('@ac AC-03 @case AC-03.3 revised owner delta excludes another task and recreates the repaired integration tree', (t) => {
	const x = fixture(t);
	const result = projectPreflightRepairTaskDelta(x.input);
	assert.equal(String(x.git(['show', `${result.targetTreeSha}:pkg/a.ts`])), 'a 3\n');
	assert.equal(String(x.git(['show', `${result.targetTreeSha}:pkg/b.ts`])), 'b 1\n');
	assert.equal(result.patchHash, x.hash(x.patch(x.base, result.targetTreeSha)));
});

test('@ac AC-02 @case AC-02.1 validates that completed task deltas reproduce the failed candidate before approval', (t) => {
	const x = fixture(t);
	assert.doesNotThrow(() => assertPreflightRepairBaseline(x.input));
	assert.throws(() => assertPreflightRepairBaseline({ ...x.input, failedTreeSha: x.base }),
		/do not recreate the failed candidate/);
	assert.throws(() => assertPreflightRepairBaseline({ ...x.input, integrationOrder: ['owner'] }),
		/complete integration order/);
	assert.throws(() => assertPreflightRepairBaseline({ ...x.input,
		tasks: [{ ...x.input.tasks[0], patchHash: '0'.repeat(64) }, x.input.tasks[1]],
	}), /Task delta hash mismatch/);
	assert.throws(() => assertPreflightRepairBaseline({ ...x.input,
		tasks: [{ ...x.input.tasks[0], status: 'pending' }, x.input.tasks[1]],
	}), /completed task deltas/);
});

test('@ac AC-02 @case AC-02.1 rejects a repair touching a path outside the exact approval', (t) => {
	const x = fixture(t);
	const target = x.makeTree(x.failed, { 'pkg/a.ts': 'a 3\n', 'pkg/b.ts': 'b 3\n' });
	const patch = x.patch(x.failed, target);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input,
		repair: { targetTreeSha: target, patch, patchHash: x.hash(patch), changedFiles: ['pkg/a.ts'] },
	}), /unapproved path/);
});

test('@ac AC-02 @case AC-02.4 rejects changed task and repair patch bindings', (t) => {
	const x = fixture(t);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input,
		tasks: [{ ...x.input.tasks[0], patchHash: '0'.repeat(64) }, x.input.tasks[1]],
	}), /Task delta hash mismatch/);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input,
		repair: { ...x.input.repair, patchHash: '0'.repeat(64) },
	}), /Repair patch does not match/);
});

test('@ac AC-03 @case AC-03.2 rejects incomplete or incompatible integration histories', (t) => {
	const x = fixture(t);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input, integrationOrder: ['owner'] }),
		/complete integration order/);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input, failedTreeSha: x.base }),
		/Repair patch does not match/);
	const otherFailed = x.makeTree(x.failed, { 'pkg/b.ts': 'different\n' });
	const otherRepaired = x.makeTree(otherFailed, { 'pkg/a.ts': 'a 3\n' });
	const patch = x.patch(otherFailed, otherRepaired);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input, failedTreeSha: otherFailed,
		repair: { targetTreeSha: otherRepaired, patch, patchHash: x.hash(patch), changedFiles: ['pkg/a.ts'] },
	}), /do not recreate the failed candidate/);
});

test('@ac AC-03 @case AC-03.3 rejects repairs that depend on another task modifying the same file', (t) => {
	const x = fixture(t);
	const owner = x.input.tasks[0];
	const failed = x.makeTree(owner.targetTreeSha, { 'pkg/a.ts': 'a 2\nother\n' });
	const repaired = x.makeTree(failed, { 'pkg/a.ts': 'a 3\nother\n' });
	const otherPatch = x.patch(owner.targetTreeSha, failed);
	const repairPatch = x.patch(failed, repaired);
	assert.throws(() => projectPreflightRepairTaskDelta({ ...x.input, failedTreeSha: failed,
		tasks: [owner, { ...x.input.tasks[1], parentTreeSha: owner.targetTreeSha, targetTreeSha: failed,
			patchHash: x.hash(otherPatch), authoredPaths: ['pkg/a.ts'] }],
		repair: { targetTreeSha: repaired, patch: repairPatch, patchHash: x.hash(repairPatch), changedFiles: ['pkg/a.ts'] },
	}), /Closure delta conflict/);
});
