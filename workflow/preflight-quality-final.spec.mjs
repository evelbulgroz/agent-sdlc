import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { captureCandidateInventory } from '../execution/candidate-inventory.ts';
import { eligibleParentTasks, materializeClosureTree } from '../execution/eligible-closure.ts';
import { captureTaskDelta } from '../execution/task-tree-delta.ts';
import { liveRunRoot } from '../persistence/run-paths.ts';
import { sha256 } from '../policy/contracts.ts';
import { taskQualityFixture } from '../testing/task-quality-fixture.ts';
import { rebuildCorrectedFinal } from './corrected-final-checkpoint.ts';
import { rebuildQualityCorrectionClosures } from './quality-correction-closures.ts';
import { createTaskQualitySession } from './task-quality-session.ts';
import { createSyntheticCommit } from './worktrees.ts';

async function fixture(t) {
	const f = taskQualityFixture(t);
	for (const task of f.plan.tasks) {
		const plan = f.store.getTaskPlan(f.runId);
		const parentTreeSha = materializeClosureTree({ baseTreeSha: f.tree,
			tasks: eligibleParentTasks(plan, task.taskId), rootDir: f.rootDir, gitCli: execFileSync });
		const worktreeDir = path.join(liveRunRoot(f.rootDir), f.runId, 'worktrees', task.taskId);
		if (!fs.existsSync(worktreeDir)) {
			const commit = createSyntheticCommit({ parentTreeSha, baseCommitSha: f.base,
				rootDir: f.rootDir, gitCli: execFileSync });
			execFileSync('git', ['worktree', 'add', '--quiet', '--detach', worktreeDir, commit], { cwd: f.rootDir });
		}
		if (task.taskId === 'vertical-task') {
			fs.writeFileSync(path.join(worktreeDir, 'src/a.spec.mjs'),
				"import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
				"import { value } from './a.ts';\ntest('@ac AC-01 @case AC-01.1 visible', () => assert.equal(value, 1));\n");
		}
		const candidate = { ...task, parentTreeSha };
		Object.assign(candidate, captureTaskDelta({ task: candidate, worktreeDir,
			rootDir: f.rootDir, gitCli: execFileSync, rawPatchHash: true }));
		await f.session.hooks.verifyTask(candidate, worktreeDir);
	}
	const plan = f.store.getTaskPlan(f.runId);
	const revisions = new Map(f.store.quality.listCurrentTaskRevisions(f.runId).map(revision => [revision.taskId, revision]));
	const tasks = plan.tasks.map(task => {
		const revision = revisions.get(task.taskId);
		return { ...task, status: 'completed', parentTreeSha: revision.parentTreeSha,
			targetTreeSha: revision.targetTreeSha, patchHash: revision.patchHash };
	});
	const tree = materializeClosureTree({ baseTreeSha: f.tree, tasks, rootDir: f.rootDir, gitCli: execFileSync });
	const correctionId = 'preflight-test';
	const correction = { runId: f.runId, correctionId, source: 'preflight', basisArtifact: '0'.repeat(64),
		binding: { runId: f.runId, bindingHash: '0'.repeat(64), expectedRevisions: [], affectedTaskIds: ['vertical-task'] },
		status: 'invalidated' };
	f.store.database.prepare(`INSERT INTO quality_records (run_id,kind,record_id,content_hash,record_json,status)
		VALUES (?,?,?,?,?,?)`).run(f.runId, 'correction', correctionId, sha256(correction), JSON.stringify(correction), 'rebuilding');
	const stagedSession = createTaskQualitySession(f.runtime, f.snapshot, plan, {
		correctionId, revisions, affectedTaskIds: ['vertical-task'],
	});
	const vertical = tasks.find(task => task.taskId === 'vertical-task');
	await stagedSession.hooks.verifyTask(vertical,
		path.join(liveRunRoot(f.rootDir), f.runId, 'worktrees', 'vertical-task'));
	return { ...f, plan, tasks, revisions, tree, correctionId,
		snapshot: { ...f.snapshot, state: 'ESCALATED', targetTreeSha: tree, authorVendor: 'google' } };
}

test('@ac AC-03 @case AC-03.3 preflight correction rebuilds a first final closure when none was previously recorded', async t => {
	const f = await fixture(t);
	assert.equal(f.store.quality.listClosures(f.runId).some(closure => closure.binding.checkpointKind === 'final'), false);
	const closures = await rebuildQualityCorrectionClosures({ runtime: f.runtime, snapshot: f.snapshot,
		plan: f.plan, tasks: f.tasks, revisions: f.revisions, correctionId: f.correctionId, session: f.session });
	const final = closures.find(closure => closure.binding.checkpointKind === 'final');
	assert.ok(final);
	assert.equal(final.binding.treeSha, f.tree);
	assert.notEqual(f.tree, f.tasks[0].targetTreeSha);
	assert.throws(() => f.store.quality.completeCorrection({ runId: f.runId, correctionId: f.correctionId,
		expectedBudgetLedgerHash: f.store.quality.budgetHash(f.runId),
		stagedRevisions: [{ taskId: 'vertical-task', executionRevision: 1 }],
		closures: [{ checkpointId: final.binding.checkpointId, candidateRevision: final.binding.candidateRevision }],
		candidateTreeSha: f.tasks[0].targetTreeSha }), /final candidate does not match/);
	f.store.quality.completeCorrection({ runId: f.runId, correctionId: f.correctionId,
		expectedBudgetLedgerHash: f.store.quality.budgetHash(f.runId),
		stagedRevisions: [{ taskId: 'vertical-task', executionRevision: 1 }],
		closures: [{ checkpointId: final.binding.checkpointId, candidateRevision: final.binding.candidateRevision }],
		candidateTreeSha: f.tree });
	assert.equal(f.store.quality.getCurrentTaskRevision(f.runId, 'vertical-task').executionRevision, 1);
});

test('@ac AC-03 @case AC-03.3 preflight final verification uses the authorized base HEAD with the repaired tree', async t => {
	const f = await fixture(t);
	const final = await rebuildCorrectedFinal({ runtime: f.runtime, snapshot: f.snapshot,
		plan: f.plan, tasks: f.tasks, revisions: f.revisions, correctionId: f.correctionId });
	const dir = path.join(liveRunRoot(f.rootDir), f.runId, 'worktrees/preflight-quality-final');
	assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(), f.base);
	assert.equal(captureCandidateInventory({ worktreeDir: dir, baseCommitSha: f.base,
		targetTreeSha: f.tree }).candidateTreeSha, final.binding.treeSha);
	const source = path.join(dir, 'src/a.ts');
	fs.writeFileSync(source, 'export const value = 99;\n');
	await assert.rejects(rebuildCorrectedFinal({ runtime: f.runtime, snapshot: f.snapshot,
		plan: f.plan, tasks: f.tasks, revisions: f.revisions, correctionId: f.correctionId }), /Candidate/);
	assert.equal(fs.readFileSync(source, 'utf8'), 'export const value = 99;\n');
	assert.equal(fs.readFileSync(path.join(f.rootDir, 'src/a.ts'), 'utf8'), 'export const value = 1;\n');
});
