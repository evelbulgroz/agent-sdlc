import { commandBindingHash, commandScope } from '../host/command-evidence.ts';
import { sha256 } from '../policy/contracts.ts';

export function configurePinnedEvidencePlan(plan, newPath, create, sliceEvidence) {
	const [task] = plan.tasks;
	const [obligation] = plan.evidenceObligations;
	const [adapter] = plan.adapterBindings;
	adapter.caseIdentity = 'case-file-criterion';
	adapter.packageRoot = 'src';
	adapter.commandSha256 = commandBindingHash(adapter.argv, adapter.executable.sha256, adapter.pins, [], commandScope(adapter));
	obligation.owner.id = task.taskId;
	obligation.implementationPaths = [newPath];
	obligation.adapterBindingHash = sha256(adapter);
	const file = obligation.testCases[0].file;
	task.authoredPaths.push(file);
	task.implementation.edits.push(create(file));
	task.sliceId = 'vertical';
	if (sliceEvidence) plan.evidenceObligations.push({
		...obligation, obligationId: 'slice-visible', caseId: 'AC-01.2',
		owner: { kind: 'slice', id: task.sliceId }, testCases: [{ file, caseKey: 'slice-visible' }],
	});
	task.acceptanceCriteria = ['AC-01'];
	plan.slices = plan.slices.filter(slice => slice.sliceId === task.sliceId).map(slice => ({ ...slice, dependsOn: [] }));
	plan.tasks = [task];
	plan.integrationOrder = [task.taskId];
}
