import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { ArtifactStore } from '../../../persistence/artifacts.ts';
import { RoleRegistry } from '../../../roles/role-registry.ts';
import { runLivePilotTaskPair } from '../../../workflow/pilot-live-task-pair.ts';
import { preparePilotTaskLaunchGrant } from '../../../workflow/pilot-task-launch.ts';
import { projectPilotTaskReceipt } from '../../../workflow/pilot-task-receipt.ts';

export async function exerciseLiveTaskPair(t, { measurement, input }, { options, settle, attempts }, { omitCheck = false } = {}) {
	const root = fs.mkdtempSync(`${os.tmpdir()}/sdlc-live-pair-`);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const candidates = { api: `${root}/api`, codex: `${root}/codex` };
	const caseIds = ['AC-1.1'];
	const files = {
		'pkg/test.ts': 'test("approved @case AC-1.1", () => expect(true).toBe(true));\n',
		'pkg/feature.ts': 'export const feature = true;\n',
	};
	for (const directory of Object.values(candidates)) {
		fs.mkdirSync(directory, { mode: 0o700 });
		fs.mkdirSync(`${directory}/pkg`, { mode: 0o700 });
		for (const file of Object.keys(files)) fs.writeFileSync(`${directory}/${file}`, 'abc', { mode: 0o600 });
	}
	const { activation } = input;
	const { tasks } = activation.planning;
	const estimates = [2300, 3400];
	const { grant, approvalHash } = preparePilotTaskLaunchGrant({ ...input,
		codexTaskReservations: tasks.map(({ taskId }, index) => ({ taskId, estimatedMicrousd: estimates[index] })),
	});
	const edit = path => ({ path, candidateRevision: 0, expectedFileHash: createHash('sha256').update('abc').digest('hex'),
		change: { kind: 'replace', content: files[path] } });
	const check = { candidateRevision: 1 };
	const apiPrompts = new Map();
	const codexPrompts = new Map();
	const commands = new Map(tasks.map(({ taskId, authoredPaths: [file] }) => [taskId, [
		{ kind: 'tool_call', toolName: 'propose_edit', parameters: edit(file) },
		{ kind: 'tool_call', toolName: 'run_check', parameters: check },
		{ kind: 'complete', summary: 'Done' },
	]]));
	let stage;
	let bound = 0;
	const artifacts = new Map();
	const artifactStore = new ArtifactStore({
		artifactsDir: `${root}/artifacts`, runtimeStore: { registerArtifact: row => artifacts.set(row.hash, row) },
	});
	const report = await runLivePilotTaskPair({
		...options, input: grant, approvedHash: approvalHash, candidates, signal: new AbortController().signal,
		measureSources: async () => measurement, roleRegistry: new RoleRegistry(),
		artifactStore,
		owner: {
			stateRoot: root, register: options.register, inspect: options.inspect,
			measure: async () => ({ pins: {
				...measurement, policyFileSha256: activation.policy.baseFileSha256, codexVersion: activation.codex.version,
			} }),
			async bind() {
				assert.equal(++bound, 1);
				return {
					async assessApi() {},
					async executeApi(request) {
						const arm = request.runId === activation.api.runId ? 'api' : 'codex';
						const phase = request.attribution.phase;
						const route = phase === 'qa' ? activation.reviewRoutes[0] : activation[arm];
						if (phase === 'implementation' && !apiPrompts.has(stage.taskId)) apiPrompts.set(stage.taskId, request.prompt);
						settle(arm, route, phase, request.operationId);
						const output = phase === 'qa' ? { status: 'PASS', findings: [] } : { action: commands.get(stage.taskId).shift() };
						return { schemaVersion: '1.0.0', status: 'succeeded', output, operationId: request.operationId,
							route: { ...route, provider: route.vendor, canonicalVendor: route.vendor } };
					},
					async executeCodex({ taskId, estimatedMicrousd, openBridge, segment }) {
						codexPrompts.set(taskId, segment.prompt);
						assert.equal(estimatedMicrousd, estimates[tasks.findIndex(task => task.taskId === taskId)]);
						const bridge = await openBridge(`offline-${taskId}`, new AbortController().signal);
						try {
							await callTool(bridge, 'propose_edit', edit(stage.authoredPaths[0]));
							if (!omitCheck) await callTool(bridge, 'run_check', check);
							assert.match(await bridge.fence(), /^[a-f0-9]{64}$/u);
						} finally {
							await bridge.close();
						}
						settle('codex', activation.codex, 'implementation', taskId);
						return { status: 'finished', result: { status: 'succeeded' } };
					},
				};
			},
		},
		async prepareTask({ arm }, task) {
			stage = task;
			const [file] = task.authoredPaths;
			return {
				specSummary: 'Implement the approved stage.', acceptanceCriteria: ['The approved checks pass.'],
				command: ['fixed-check'], execCli: () => 'PASS', leaseFile: `${root}/${arm}-${task.taskId}.sqlite`,
				async checkSnapshot(snapshot) {
					assert.deepEqual(snapshot, { [file]: files[file] });
					return { exitCode: 0, output: 'PASS' };
				},
				async verify() { return fs.readFileSync(`${candidates[arm]}/${file}`, 'utf8') === files[file]; },
			};
		},
		async reviewEvidence(_launch, candidateDigest) {
			return {
				reviewDir: root, diff: 'Scoped changes for the approved case.', acceptanceCriteria: ['The approved case passes.'],
				touchedFiles: Object.entries(files).map(([path, content]) => ({ path, content })),
				expectedCases: caseIds, packageEvidence: { candidateDigest, caseIds,
					checks: tasks.map(({ taskId }) => ({ taskId, exitCode: 0, assertionsPassed: 1 })) },
			};
		},
	});
	for (const [taskId, prompt] of codexPrompts) {
		assert.equal(prompt, apiPrompts.get(taskId));
		assert.ok(prompt.includes(`Task: ${taskId}`));
		assert.match(prompt, /### Task boundary[\s\S]+Add @case/u);
	}
	assert.equal(artifacts.get(report.receiptHash)?.redactionStatus, 'redacted');
	const receipt = JSON.parse(fs.readFileSync(`${root}/artifacts/${report.receiptHash}.json`, 'utf8'));
	assert.equal(receipt.approvalHash, approvalHash);
	assert.deepEqual(receipt.arms, report.arms);
	const projection = projectPilotTaskReceipt({ receipt, receiptHash: report.receiptHash, approvedGrantHash: approvalHash, manifest: activation });
	assert.equal(projection.scoreable, false);
	assert.equal(projection.budget.operations.length, attempts.length);
	assert.equal(projection.budget.billedMicrousd, null);
	assert.equal(projection.arms[0].terminal.state, 'qa-passed');
	assert.deepEqual(projection.arms[0].review.packageEvidence.caseIds, caseIds);
	assert.equal(projection.arms[1].terminal.state, omitCheck ? 'failed' : 'qa-passed');
	assert.throws(() => projectPilotTaskReceipt({
		receipt: { ...receipt, armOrder: ['codex', 'api'] },
		receiptHash: report.receiptHash, approvedGrantHash: approvalHash, manifest: activation,
	}), { code: 'AUTHORIZATION_INVALID' });
	return { report, attempts };
}

async function callTool(bridge, name, args) {
	const response = await fetch(bridge.url, { method: 'POST', headers: {
		authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json',
	}, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
	assert.equal(response.status, 200);
	assert.equal((await response.json()).result.isError, undefined);
}
