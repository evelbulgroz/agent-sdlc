import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RepositoryModelGovernor } from '../../../adapters/model-governor.ts';
import { MinimalExecutor } from '../../../execution/minimal-executor.ts';
import { computeWorktreeDigest } from '../../../execution/minimal-verification.ts';
import { startPilotFixtureBridge } from '../../../execution/pilot-fixture-bridge.ts';
import { RoleRegistry } from '../../../roles/role-registry.ts';
import { runApprovedPilotTaskPair } from '../../../workflow/pilot-task-pair.ts';
import { makeConnectFixture } from './codex-connect-fixture.mjs';
import { executeNativeFixture, nativeFixtureLaunchHash } from './codex-native-owner.mjs';
import { responsesFixtureTurnCount } from './codex-responses-fixture.mjs';
import { loadGovernorPilot, segmentFixture } from './pilot-recovery-owner.mjs';
import { fixtureQa, reviewFixtureCandidate } from './pilot-tool-parity-qa.mjs';
import { offlinePairGrant } from './pilot-pair-grant.mjs';

const model = 'gpt-6.2-sol';
const profile = 'agent-sdlc-default';
const apiRoute = 'openai-compatible-quality';
const tool = (toolName, parameters) => ({ kind: 'tool_call', toolName, parameters });
const digest = value => createHash('sha256').update(value).digest('hex');
const exec = (command, args, opts) => execFileSync(command, args, { ...opts, env: {} });

function scriptedApi(task, edits, route, Adapter) {
	const actions = [tool('list_paths', {})];
	for (const [index, edit] of edits.entries()) {
		actions.push(tool('read_file', { path: edit.path, start_line: 1, end_line: 2 }));
		actions.push(tool('propose_edit', {
			path: edit.path, candidateRevision: index, expectedFileHash: digest(edit.before),
			change: { kind: 'replace', content: edit.after },
		}));
	}
	actions.push(tool('run_check', { candidateRevision: edits.length }), { kind: 'complete', summary: 'Fixture oracle applied.' });
	let index = 0;
	return new Adapter(route, {
		env: { OPENAI_API_KEY: 'synthetic-only' },
		rejectRedirects: true,
		async fetchImpl(_url, init) {
			const request = JSON.parse(init.body);
			const [{ content }] = request.messages;
			const prompt = typeof content === 'string' ? content : content.map(part => part.text).join('');
			const { schema: structuredOutputSchema } = request.response_format.json_schema;
			assert.equal(request.model, model);
			assert.equal(request.reasoning_effort, 'low');
			assert.deepEqual(structuredOutputSchema.properties.action.anyOf.slice(0, -1)
				.map(arm => arm.properties.toolName.enum[0]), ['list_paths', 'read_file', 'propose_edit', 'run_check']);
			assert.match(prompt, /preconfigured|Use run_check/u);
			const action = actions[index++];
			assert.ok(action);
			if (index === 2) {
				assert.ok(prompt.includes(JSON.stringify(task.readablePaths.toSorted())));
			} else if (action.toolName === 'propose_edit') {
				assert.ok(prompt.includes(JSON.stringify(action.parameters.expectedFileHash)));
				assert.ok(prompt.includes(`"candidateRevision":${action.parameters.candidateRevision}`));
			} else if (action.kind === 'complete') {
				assert.ok(prompt.includes(`"exitCode":0,"output":`));
				assert.ok(prompt.includes(`"candidateRevision":${edits.length}`));
			}
			return Response.json({
				model, choices: [{ message: { content: JSON.stringify({ action }) } }],
				usage: { prompt_tokens: 120, completion_tokens: 20 },
			}, { headers: { 'x-request-id': `synthetic-implementation-${task.taskId}-${index}` } });
		},
	});
}

export async function rehearsePilotTools({
	root, pins, governorRoot, arms, tasks, execCli = exec, requireIdentity = false, reviewEvidence, approvedBase,
}) {
	const governor = await loadGovernorPilot(governorRoot);
	const governorPath = path.join(governorRoot, 'governor.ts');
	const { pilotEffectivePolicyHash } = await import(pathToFileURL(governorPath).href);
	const stateRoot = path.join(root, 'ledger');
	const executeOptions = { stateRoot, policyPath: path.join(governorRoot, 'policy/default-policy.json'), localPolicyPath: null };
	const fromGovernor = file => import(pathToFileURL(path.join(governorRoot, file)).href);
	const [{ OpenAICompatibleModelAdapter }, { inspectPilotImplementationParity }] = await Promise.all([
		fromGovernor('adapters/openai-compatible.ts'), fromGovernor('governor/pilot-implementation-parity.ts'),
	]);
	const routeConfig = JSON.parse(fs.readFileSync(executeOptions.policyPath)).routes.find(route => route.id === apiRoute);
	const ledger = governor.ModelUsageLedger.forPilot({ stateRoot });
	const scopeId = 'offline-tool-parity';
	const deadlineAtMs = Date.now() + 300_000;
	const member = (arm) => ({
		runId: `2026-12-19-parity-${arm}`, phase: 'implementation', profile,
		routeId: arm === 'api' ? apiRoute : 'codex', mode: arm === 'api' ? 'api-call' : 'cli-segment',
	});
	const qaMember = arm => ({ ...fixtureQa, runId: member(arm).runId, mode: 'api-call' });
	const effectivePolicyHash = pilotEffectivePolicyHash(executeOptions);
	let registrationHash;
	if (!approvedBase) registrationHash = ledger.register({
		scopeId, deadlineAtMs, ceilingMicrousd: 5_000_000,
		members: ['api', 'codex'].flatMap(arm => reviewEvidence ? [member(arm), qaMember(arm)] : [member(arm)])
			.map(({ runId, phase, profile, routeId, mode }) => ({ runId, phase, profile, routeId, mode })),
		policyHash: effectivePolicyHash,
	});
	const completed = { api: new Set(), codex: new Set() };
	const stageResults = [];
	const reviews = [];
	async function runTask(arm, task) {
		const { taskId, authoredPaths, readablePaths, allowedPathPrefixes, verificationCommand, checkSnapshot } = task;
		const edits = task.edits.filter(({ before, after }) => before !== after);
		assert.ok(edits.length > 0 && edits.every(edit => authoredPaths.includes(edit.path)));
		assert.ok(task.dependsOn.every(id => completed[arm].has(id)));
		const worktreeDir = arms[arm];
		const route = member(arm);
		for (const edit of edits) assert.equal(fs.readFileSync(path.join(worktreeDir, edit.path), 'utf8'), edit.before);
		const checks = [];
		let taskSandboxHash;
		const stageCheck = async (files, signal) => {
			const result = await checkSnapshot(files, signal, arm);
			checks.push(result.exitCode);
			return result;
		};
		const directory = fs.mkdtempSync(path.join(root, `${arm}-${taskId}-`));
		if (arm === 'api') {
			const port = new RepositoryModelGovernor({
				governorPath, executeOptions: {
					...executeOptions, adapters: new Map([[apiRoute, scriptedApi(task, edits, routeConfig, OpenAICompatibleModelAdapter)]]) },
				pilotApi: { scopeId, registrationHash, routes: [route] },
			});
			const bridge = await startPilotFixtureBridge({
				worktreeDir, allowedPathPrefixes, readablePaths, authoredPaths, checkSnapshot: stageCheck,
				maxToolCalls: 2 + edits.length * 2,
				lease: { leaseFile: path.join(directory, 'lease.sqlite'), attemptId: `${arm}-${taskId}` },
			});
			try {
				await port.assertAvailable();
				let governorError;
				const observed = async (call, request) => {
					try {
						return await call.call(port, request);
					} catch (error) {
						governorError = error;
						throw error;
					}
				};
				const executor = new MinimalExecutor({
					governor: {
						assertCanReserve: (request) => observed(port.assertCanReserve, request),
						execute: (request) => observed(port.execute, request),
					},
					roleRegistry: new RoleRegistry(), execCli,
					artifactStore: { writeJson: (kind, payload) => digest(JSON.stringify([kind, payload])) },
				});
				const result = await executor.execute({
					runId: route.runId, taskId, worktreeDir, authoredPaths, pilotFixtureTools: bridge.toolSurface,
					specSummary: task.specSummary, acceptanceCriteria: task.acceptanceCriteria,
					allowedWritePathPrefixes: allowedPathPrefixes, verificationCommands: [verificationCommand],
					maxSourceEditIterations: 1,
				});
				if (governorError) throw governorError;
				assert.equal(result.status, 'completed', JSON.stringify(result));
				assert.equal(bridge.revokeAndDrain().candidateRevision, edits.length);
			} finally {
				await bridge.close();
			}
		} else {
			const segment = {
				...segmentFixture(), prompt: task.specSummary ?? `Offline fixture task: ${taskId}`, reasoningEffort: 'low',
				signal: AbortSignal.timeout(105_000),
			};
			const connection = await makeConnectFixture(directory, governorRoot, responsesFixtureTurnCount(edits.length, true));
			const identityFixture = requireIdentity ? 'matching' : undefined;
			const launchConfigHash = nativeFixtureLaunchHash(pins, [], connection, identityFixture, true);
			const candidateBindingHash = computeWorktreeDigest(worktreeDir, readablePaths);
			const outcome = await executeNativeFixture({
				pins, governor, ledger, scopeId, segment, model, candidateBindingHash, launchConfigHash,
				worktreeDir, edits, allowedPathPrefixes, readablePaths, authoredPaths, checkSnapshot: stageCheck,
				connectFixture: connection, identityFixture,
				admission: {
					...route, registrationHash, deadlineAtMs, estimatedMicrousd: 5000,
					operationId: `parity-${taskId}`,
					inputHash: governor.codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash, requireIdentity),
				},
			});
			assert.equal(outcome.fenced.candidateRevision, edits.length);
			assert.equal(outcome.egress.closedBeforeSettlement, true);
			taskSandboxHash = outcome.egress.taskSandboxHash;
			execCli(verificationCommand[0], verificationCommand.slice(1), { cwd: worktreeDir, timeout: 120_000 });
		}
		assert.deepEqual(checks, [0]);
		completed[arm].add(taskId);
		stageResults.push({
			arm, taskId, edits: edits.length, checks: checks.length, digest: computeWorktreeDigest(worktreeDir, authoredPaths),
			...(taskSandboxHash ? { taskSandboxHash } : {}),
		});
	}
	async function reviewArm(arm) {
		assert.ok(requireIdentity && reviewEvidence, 'QA rehearsal requires implementation identity and package evidence');
		const receipt = await reviewFixtureCandidate({
			root, arm, worktreeDir: arms[arm], tasks, runId: member(arm).runId,
			scopeId, registrationHash, ledger, governorPath, executeOptions, packageEvidence: reviewEvidence(arm),
		});
		reviews.push(receipt);
		return { ...receipt, status: 'PASS' };
	}
	let pair;
	if (approvedBase) {
		assert.ok(reviewEvidence && requireIdentity);
		const qualifier = offlinePairGrant({
			approvedBase, pins, governorRoot, tasks, arms, scopeId, member, qa: fixtureQa, effectivePolicyHash, deadlineAtMs,
		});
		const { grant, approvalHash } = await qualifier.grant();
		const paths = [...new Set(tasks.flatMap(task => task.authoredPaths))].sort();
		pair = await runApprovedPilotTaskPair({
			input: grant, approvedHash: approvalHash, snapshots: qualifier.snapshots, rootDir: qualifier.rootDir,
			gitCli: qualifier.gitCli, now: () => new Date(), measure: qualifier.measure,
			register(registration, options) { return registrationHash = ledger.register(registration, options); },
			inspect: ledger.inspect.bind(ledger),
			async executeTask({ arm }, task) {
				const scenario = tasks.find(candidate => candidate.taskId === task.taskId);
				assert.ok(scenario);
				await runTask(arm, scenario);
				return { status: 'completed' };
			},
			measureCandidate: ({ arm }) => computeWorktreeDigest(arms[arm], paths),
			review: ({ arm }) => reviewArm(arm),
		});
		assert.equal(pair.status, 'completed', JSON.stringify(pair));
	} else {
		for (const arm of ['api', 'codex']) {
			for (const task of tasks) await runTask(arm, task);
			if (reviewEvidence) await reviewArm(arm);
		}
	}
	for (const task of tasks) {
		const results = stageResults.filter(({ taskId }) => taskId === task.taskId);
		assert.equal(results.length, 2);
		assert.equal(results[0].digest, results[1].digest);
	}
	if (reviewEvidence) assert.equal(reviews[0].artifactHash, reviews[1].artifactHash);
	const { attempts, accounting } = ledger.inspect(scopeId);
	assert.equal(accounting.heldMicrousd, 0n);
	assert.equal(accounting.reservedMicrousd, 0n);
	assert.ok(attempts.every(attempt => attempt.quiescenceHash && attempt.usage?.kind === 'complete'));
	if (reviewEvidence) {
		const order = attempts.map(({ request }) => [request.runId, request.phase]);
		const expected = ['api', 'codex'].flatMap(arm => {
			const { runId } = member(arm);
			return [...order.filter(([id, phase]) => id === runId && phase === 'implementation'), [runId, 'qa']];
		});
		assert.deepEqual(order, expected);
	}
	const implementationParity = requireIdentity ? inspectPilotImplementationParity({
		ledger: governor.ModelUsageLedger.forPilot({ stateRoot }), scopeId, registrationHash,
		apiRunId: member('api').runId, codexRunId: member('codex').runId,
	}) : undefined;
	if (requireIdentity) assert.equal(implementationParity?.status, 'match', JSON.stringify(implementationParity));
	return { scoreable: false, stageResults, apiCalls: attempts.filter(({ request }) =>
		request.phase === 'implementation' && request.mode === 'api-call').length,
		codexSegments: attempts.filter(({ request }) => request.mode === 'cli-segment').length, heldMicrousd: '0',
		implementationParity, reviews, ...(pair && { pair }) };
}

async function qualifyStandalone() {
	const [binary, codeModeHost, governorRoot, version, binaryHash, hostHash, identity] = process.argv.slice(2);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pilot-tool-parity-'));
	const pins = { binary, codeModeHost, version, binaryHash, hostHash };
	const note = 'src/page.txt';
	const legacy = 'src/legacy.txt';
	const base = `${'some content\n'.repeat(1890)}unwired\n`;
	const final = base.replace('unwired\n', 'wired\n');
	const arms = { api: path.join(root, 'api'), codex: path.join(root, 'codex') };
	try {
		for (const candidate of Object.values(arms)) {
			fs.mkdirSync(path.join(candidate, 'src'), { recursive: true });
			fs.writeFileSync(path.join(candidate, note), base);
			fs.writeFileSync(path.join(candidate, legacy), 'original\n');
		}
		const stages = [
			{ taskId: 'legacy', dependsOn: [], before: 'original\n', after: 'prepared\n', path: legacy, note: base },
			{ taskId: 'wiring', dependsOn: ['legacy'], before: base, after: final, path: note, note: final },
		];
		const tasks = stages.map(stage => {
			const source = `const fs=require('node:fs');const a=require('node:assert/strict');` +
				`a.equal(fs.readFileSync(${JSON.stringify(legacy)},'utf8'),'prepared\\n');` +
				`a.equal(fs.readFileSync(${JSON.stringify(note)},'utf8'),${JSON.stringify(stage.note)});`;
			const verificationCommand = [process.execPath, '-e', source];
			return {
				taskId: stage.taskId, dependsOn: stage.dependsOn, edits: [stage],
				authoredPaths: [legacy, note], readablePaths: [legacy, note], allowedPathPrefixes: ['src'], verificationCommand,
				async checkSnapshot(files) {
					const check = fs.mkdtempSync(path.join(root, 'check-'));
					fs.mkdirSync(path.join(check, 'src'));
					for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(check, file), content);
					const outcome = spawnSync(process.execPath, ['-e', source], { cwd: check, env: {}, encoding: 'utf8', timeout: 5000 });
					return { exitCode: outcome.status ?? 1, output: outcome.stderr };
				},
			};
		});
		const requireIdentity = identity === 'identity';
		console.log(JSON.stringify(await rehearsePilotTools({
			root, pins, governorRoot, arms, tasks, requireIdentity,
			reviewEvidence: requireIdentity ? () => ({ caseIds: [], package: 'both fixture checks passed' }) : undefined,
		})));
	} finally {
		fs.rmSync(root, { force: true, recursive: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await qualifyStandalone();
