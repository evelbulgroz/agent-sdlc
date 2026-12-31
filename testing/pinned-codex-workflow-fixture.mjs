import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../cli/cli.ts';
import { commandBindingHash, commandScope } from '../host/command-evidence.ts';
import { ArtifactStore } from '../persistence/artifacts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';
import { readTaskSegmentLease } from '../persistence/task-segment-lease.ts';
import { sha256 } from '../policy/contracts.ts';
import { RoleRegistry } from '../roles/role-registry.ts';
import { SdlcWorkflowRuntime } from '../workflow/graph.ts';
import { readPinnedTaskSelection } from '../workflow/pinned-task-selection.ts';
import { readSegmentVerificationInput, readSelectedSegmentVerificationInput } from '../workflow/task-segment-verification-input.ts';
import { resolveWorktreeDir } from '../workflow/worktrees.ts';
import { checkpointState } from './cli-test-support.ts';
import { FakeModelGovernor } from './fake-model-governor.ts';
import { citedCandidateTest, nativeCandidateTest } from './pinned-preflight-fixture.mjs';
import { assertVerifiedCount, baseVerification, pinnedFixtureVerifier } from './pinned-check-baseline-support.mjs';
import { fakePinnedShellSegment } from './fake-pinned-shell-segment.mjs';
import { workspaceFixture } from './frozen-route-workspace-fixture.mjs';
import { bindCliTaskFixtureApproval } from './registered-cli-bridge-fixture.mjs';
import { SILENT_STREAMS } from './shell-driver-support.ts';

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

export async function exercisePinnedCodexGraph(t, input, previous, file, {
	interrupted = false, shell = false, acceptance, qa, preflight, rehearsal, probe, host,
} = {}) {
	const hasSliceObligation = input.plan.evidenceObligations.some(entry => entry.owner.kind === 'slice');
	bindCliTaskFixtureApproval(input, hasSliceObligation ? '; AC-01.2: Verify slice visibility' : '');
	const { store, frozen, db, artifactsDir } = workspaceFixture(t, input, previous, {
		useRuntimeHashes: true, useRuntimePaths: shell,
	});
	const { rootDir } = input;
	host?.prepare?.(rootDir);
	const { runId } = frozen;
	const actual = rehearsal?.governor();
	const governedQa = rehearsal?.governedQa;
	let registered;
	let registrations = 0;
	let launched = 0;
	let verified = 0;
	let acceptanceRuns = 0;
	let qaCalls = 0;
	let qaInterrupted = false;
	const sliceFailed = acceptance === 'slice-failed';
	const evidenceTestFile = input.plan.evidenceObligations.find(entry => entry.owner.id === input.plan.tasks[0].taskId)
		?.testCases[0].file;
	const native = preflight?.native;
	const testSource = native ? nativeCandidateTest : qa ? citedCandidateTest : 'export const evidenceTest = true;\n';
	const restart = rehearsal?.restart;
	const expectedState = restart ? 'EXECUTING_IMPLEMENTATION' : preflight?.state ?? (qa ? 'REVIEWING_QA' : 'EXECUTING_IMPLEMENTATION');
	const orderFile = path.join(path.dirname(db), 'fixture-diff-order');
	if (acceptance === 'passed') fs.writeFileSync(orderFile, [file, evidenceTestFile].sort().reverse().join('\n') + '\n');
	const governor = new FakeModelGovernor();
	const port = {
		governor: {
			assessImplementationRoute: actual?.registration.assessImplementationRoute ?? input.assess,
			registerImplementationRun(binding, authority) {
				registrations += 1;
				registered = binding;
				return actual ? actual.registration.registerImplementationRun(binding, authority) : { runId, digest: sha256(binding) };
			},
		},
		criticProfiles: input.criticProfiles,
		codexCandidateQualification: {
			...native,
			signal: host?.signal ?? new AbortController().signal,
			...(host?.command ? { hostCommand: host.command } : {}),
			preflightRunner: host ? host.runner : preflight?.runner,
			...(governedQa ? { governedQa } : qa ? { qaGovernor: { synthetic: true, async execute(request) {
				qaCalls++;
				assert.equal(request.profile, 'critic-review');
				assert.deepEqual(request.routingConstraints.excludedVendors, ['openai']);
				assert.match(request.prompt, /AC-01\.2/);
				assert.match(request.prompt, /src\/a\.spec\.mjs/);
				if (qa === 'lost') throw new Error('qa lost');
				return {
					operationId: request.operationId, output: { status: qa === 'rejected' ? 'FAIL' : 'PASS', findings: [] },
					route: { canonicalVendor: qa === 'same-vendor' ? 'openai' : 'anthropic', model: 'fixture-critic' },
				};
			} } } : {}),
			checkRunner: native?.checkRunner ?? (async () => assert.fail()),
			...(acceptance ? { async acceptanceRunner(args) {
				const { registration, readOnlySource, snapshotDirectory, maxReportBytes, signal } = args;
				acceptanceRuns += 1;
				assert.equal(readOnlySource, true);
				assert.equal(signal.aborted, false);
				assert.equal(maxReportBytes, registration.limits.maxReportBytes);
				assert.equal(fs.existsSync(path.join(snapshotDirectory, '.git')), false);
				assert.equal(baseVerification(snapshotDirectory, file), null);
				assert.equal(fs.readFileSync(path.join(snapshotDirectory, evidenceTestFile), 'utf8'), testSource);
				if (native) return native.acceptanceRunner(args);
				if (acceptance === 'timeout') throw new Error('timeout');
				const atSlice = path.basename(snapshotDirectory).startsWith('pinned-slice-');
				const reportFile = acceptance === 'wrong-source' || (atSlice && sliceFailed) ? 'src/other.spec.mjs' : evidenceTestFile;
				const sliceCase = atSlice && hasSliceObligation
					? `<testcase file="${reportFile}" name="@ac AC-01 @case AC-01.2"/>` : '';
				const reportBytes = Buffer.from(acceptance === 'empty' ? '' :
					`<testsuite><testcase file="${reportFile}" name="@ac AC-01 @case AC-01.1"/>${sliceCase}</testsuite>`);
				if (acceptance === 'mutated-source') fs.writeFileSync(path.join(snapshotDirectory, evidenceTestFile), 'mutated');
				return { exitCode: 0, reportBytes };
			} } : {}),
			verificationRunner: pinnedFixtureVerifier({ argv: input.plan.tasks[0].verificationCommand, file, native, probe, onCall: () => verified++ }),
			createGovernor(ports) {
				const segment = actual?.createSegment(ports) ??
					fakePinnedShellSegment(ports, { registered, file, native, evidenceTestFile, testSource, interrupted });
				return {
					async executeTaskSegment(request, signal) {
						launched += 1;
						return segment.executeTaskSegment(request, signal);
					},
					inspectImplementationOperation: segment.inspectImplementationOperation,
					recoverImplementationOperation: segment.recoverImplementationOperation,
				};
			},
		},
	};
	const runtimeOptions = {
		rootDir, governor, frozenRouteWorkspace: port,
		onBoundary: async (name, context) => {
			await host?.boundary?.(name, context);
			preflight?.boundary(name);
			if (qa === 'reopen' && name === 'pinned-slice-critic-returned' && !qaInterrupted) {
				qaInterrupted = true;
				throw new Error('injected loss after durable critic report');
			}
		},
		gitCli: (cmd, argv, options) => {
			if (!host) assert.equal(argv.includes('worktree'), false);
			assert.equal(argv.includes('branch'), false);
			const args = acceptance === 'passed' && argv.includes('diff-tree') && options.env?.GIT_INDEX_FILE
				? ['-c', `diff.orderFile=${orderFile}`, ...argv] : argv;
			return execFileSync(cmd, args, options);
		},
		execCli: () => assert.fail('outside port'),
	};
	const runtime = (runtimeStore, frozenRouteWorkspace = port) => new SdlcWorkflowRuntime({
		...runtimeOptions, runtimeStore, frozenRouteWorkspace, now: () => input.now,
		artifactStore: new ArtifactStore({ runtimeStore, artifactsDir }),
		registry: new RoleRegistry({ rootDir }),
	});
	const started = runtime(store);
	if (probe) return probe.after({ outcome: await started.startExternalTransition(frozen).catch(error => error), store, frozen, runtime, db, counts: () => ({ launched, verified }) });
	const rollback = acceptance === 'rollback';
	const failedAcceptance = acceptance && !['passed', 'none', 'rollback', 'slice-failed'].includes(acceptance);
	const taskId = input.plan.tasks[0].taskId;
	const completed = !restart && (acceptance === 'passed' || acceptance === 'none' || rollback || sliceFailed);
	const events = source => source.listEvents(runId).filter(event => event.eventType === 'TASK_COMPLETED');
	if (rollback) {
		store.database.exec(`CREATE TEMP TRIGGER reject_pinned_completion BEFORE INSERT ON events
			WHEN NEW.event_type = 'TASK_COMPLETED' BEGIN SELECT RAISE(ABORT, 'injected completion write failure'); END`);
		await assert.rejects(started.startExternalTransition(frozen), /injected completion write failure/);
		assert.equal(store.getTaskPlan(runId).tasks[0].status, 'in_progress');
		assert.deepEqual(store.quality.listTaskRevisions(runId, taskId), []);
		assert.deepEqual(events(store), []);
		store.database.exec('DROP TRIGGER reject_pinned_completion');
		assert.deepEqual(await started.startExternalTransition(store.getRun(runId)), store.getRun(runId));
	}
	else if (restart) {
		await checkpointState(started, frozen);
		const first = await runCli(['resume', '--run', runId], { ...runtimeOptions, streams: SILENT_STREAMS });
		assert.equal(first.result.ok, false);
		assert.match(first.human, /Governed task segment has no current, closed completion/);
	}
	else if (shell) {
		await checkpointState(started, frozen);
		let resumes = 0;
		const result = await runCli(['shell', 'watch', '--run', runId], {
			...runtimeOptions, streams: SILENT_STREAMS,
			runCliFn(args, options) {
				if (args[0] === 'resume') resumes += 1;
				return runCli(args, { ...options, streams: SILENT_STREAMS });
			},
		});
		assert.equal(result.result.state, expectedState, result.human);
		assert.deepEqual(result.result.continuation, { action: 'stop',
			reason: preflight?.reason ?? (!qa ? 'PINNED_QA_HANDOFF_PENDING' : qa === 'pass' ? 'PINNED_PREFLIGHT_HANDOFF_PENDING' : 'HALTED') }, result.human);
		assert.equal(resumes, 1);
	} else if (interrupted) await assert.rejects(started.startExternalTransition(frozen), /injected loss before governor closure/);
	else if (failedAcceptance || sliceFailed) {
		await assert.rejects(started.startExternalTransition(frozen), error => error.code === 'TASK_EXECUTION_FAILED' &&
			(!(acceptance === 'wrong-source' || sliceFailed) || error.metadata?.failureReason === 'REPORT_SOURCE_MISMATCH'));
	}
	else if (qa === 'reopen') await assert.rejects(started.startExternalTransition(frozen), /injected loss after durable critic report/);
	else if (preflight?.error) await assert.rejects(started.startExternalTransition(frozen), preflight.error);
	else {
		const result = await started.startExternalTransition(frozen);
		assert.equal(result.state, expectedState, JSON.stringify(result.lastError));
	}
	const active = store.getRun(runId);
	assert.equal(active.state, expectedState);
	assert.equal(active.worktreePath ?? null, null);
	assert.equal(fs.existsSync(resolveWorktreeDir(runId, rootDir)), false);
	assert.equal(fs.existsSync(path.join(rootDir, file)), false);
	assert.deepEqual(store.listEvents(runId).filter(event => event.eventType.startsWith('PINNED_WORKSPACE_'))
		.map(event => event.eventType), ['PINNED_WORKSPACE_PREPARED', 'PINNED_WORKSPACE_READY']);
	assert.deepEqual(store.getTaskPlan(runId).tasks.map(task => task.status),
		input.plan.tasks.map((_, index) => index === 0 ? (completed ? 'completed' : 'in_progress') : 'pending'));
	if (!completed) assert.equal(store.quality.getCurrentTaskRevision(runId, taskId), null);
	const reopened = new RuntimeStore(db);
	t.after(() => reopened.close());
	const again = runtime(reopened);
	const { status, lease } = readTaskSegmentLease(rootDir, runId);
	const next = runtime(reopened, { governor: port.governor }).startExternalTransition(active);
	if (active.state === 'READY_FOR_GIT_APPROVAL') assert.deepEqual(await next, active);
	else await assert.rejects(next, { code: 'OPERATION_NOT_PERMITTED' });
	if (restart) {
		assert.equal(status, 'open');
		const second = await runCli(['resume', '--run', runId], { ...runtimeOptions, streams: SILENT_STREAMS });
		assert.match(second.human, /Interrupted Codex segment closed without candidate promotion/);
		await rehearsal.assertStopped(runId, runtimeOptions);
		const receipts = () => reopened.listEvents(runId).filter(event => event.payload.kind === 'pinned-segment-recovery');
		assert.equal(receipts().length, 1);
		assert.ok(receipts()[0].payload.financialHoldMicrousd > 0);
		assert.equal(readTaskSegmentLease(rootDir, runId).status, 'drained');
		await assert.rejects(again.startExternalTransition(active), error => error.metadata?.reason === 'PINNED_SEGMENT_RECOVERED');
		assert.equal(receipts().length, 1);
		assert.deepEqual([reopened.quality.getBudget(runId), reopened.getGitCommit(runId)], [null, null]);
		assertVerifiedCount('restart', verified, [acceptanceRuns, qaCalls, launched], [0, 0, 1]);
		return;
	}
	if (qa) {
		assert.equal(status, 'drained');
		const pass = qa === 'pass' || qa === 'reopen';
		const proofEvents = () => reopened.listEvents(runId).filter(event => event.payload.kind === 'pinned-slice-qa-outcome');
		if (qa === 'reopen') {
			assert.deepEqual(proofEvents(), []);
			assert.equal(reopened.quality.listClosures(runId)[0].status, 'reviewing');
		}
		if (preflight) await preflight.assertReopen(again, reopened, active);
		else assert.deepEqual(await again.startExternalTransition(active), active);
		const [outcome] = proofEvents();
		const [closure] = reopened.quality.listClosures(runId);
		assert.equal(closure.status, pass ? 'accepted' : 'reviewing');
		assert.equal(outcome.payload.status, pass ? 'PASS' : qa === 'rejected' ? 'FAIL' : 'UNAVAILABLE');
		assert.equal(outcome.payload.qualityCheckpointBindingHash, sha256(closure.binding));
		assert.equal(outcome.payload.synthetic, !governedQa);
		const ready = preflight?.reason === 'GIT_APPROVAL';
		if (governedQa) {
			assert.match(outcome.payload.governorProofHash, /^[a-f0-9]{64}$/u);
			assert.equal(reopened.quality.getBudget(runId).counters.inputTokens, ready ? 14 : 7);
			assert.equal(reopened.quality.getBudget(runId).counters.outputTokens, ready ? 6 : 3);
			await rehearsal.assertQaBound(reopened, runId, taskId, again, active, file, db);
		}
		assert.equal(proofEvents().length, 1);
		assert.equal(qaCalls, governedQa ? 0 : ready ? 2 : 1);
		assert.equal(reopened.quality.getBudget(runId).counters.logicalDispatches, ready ? 2 : 1);
		assert.equal(reopened.quality.getBudget(runId).counters.physicalCalls, governedQa && ready ? 2 : governedQa ? 1 : 0);
		assert.equal(reopened.listEvents(runId).filter(event => event.payload.kind === 'pinned-slice-qa-dispatch').length, 1);
		assert.equal(reopened.listCriticReviews(runId).length, ready ? 2 : pass || qa === 'rejected' ? 1 : 0);
		assert.equal(Boolean(active.preflightBindingArtifact), ready);
		assert.equal(reopened.getGitCommit(runId), null);
		if (qa === 'pass' && !preflight) {
			const registry = reopened.quality.getWorktree(runId, closure.registryId);
			fs.writeFileSync(path.join(path.dirname(db), registry.relativePath, file), 'changed');
			await assert.rejects(again.startExternalTransition(active), /candidate-source-or-preparation-changed/);
			assert.equal(qaCalls, 1);
		}
	} else if (interrupted) {
		assert.equal(status, 'open');
		await assert.rejects(again.startExternalTransition(active), error => error.metadata?.reason === 'PINNED_SEGMENT_RECOVERY_REQUIRED');
		assert.equal(reopened.quality.getBudget(runId), null);
	} else {
		assert.equal(status, 'drained');
		if (failedAcceptance || sliceFailed) await assert.rejects(again.startExternalTransition(active));
		else if (!shell || acceptance) assert.deepEqual(await again.startExternalTransition(active), active);
		const read = completed ? readSelectedSegmentVerificationInput : readSegmentVerificationInput;
		const { receipt } = read(again, active, lease.operationId);
		assert.deepEqual(receipt.changedPaths, (evidenceTestFile ? [file, evidenceTestFile] : [file]).sort());
		if (completed) {
			const revision = readPinnedTaskSelection(again, active, lease.operationId);
			assert.deepEqual(revision, reopened.quality.getCurrentTaskRevision(runId, taskId));
			assert.equal(revision.targetTreeSha, receipt.candidate.treeSha);
			assert.equal(revision.patchHash, receipt.patchHash);
			assert.equal(events(reopened).length, 1);
			assert.equal(events(reopened)[0].payload.retainedEditsDigest, receipt.retainedEditsDigest);
			assert.throws(() => readSegmentVerificationInput(again, active, lease.operationId), { code: 'OPERATION_NOT_PERMITTED' });
		} else assert.deepEqual(events(reopened), []);
		const sliceEvidence = Boolean(evidenceTestFile && completed);
		assert.equal(reopened.quality.getBudget(runId).counters.executionInvocations, sliceEvidence ? 3 : evidenceTestFile ? 2 : 1);
		assert.equal(reopened.listEvents(runId).filter(event => event.eventType === 'VERIFICATION_PASSED' &&
			event.payload.kind === 'pinned-task-command').length, failedAcceptance || sliceFailed ? 0 : 1);
		const completions = reopened.quality.listEvidenceCompletions(runId);
		const receipts = completions.filter(entry => entry.invocation.worktreeRegistryId.startsWith('pinned-evidence-')).map(entry => entry.receipt);
		const sliceReceipt = completions.find(entry => entry.invocation.worktreeRegistryId.startsWith('pinned-slice-'))?.receipt;
		assert.equal(completions.length, sliceEvidence ? 2 : evidenceTestFile ? 1 : 0);
		const event = reopened.listEvents(runId).find(entry => entry.payload.kind === 'pinned-task-acceptance');
		if (acceptance === 'passed' || rollback || sliceFailed) {
			assert.deepEqual(receipts[0].dischargedObligationIds, ['visible']);
			assert.equal(receipts[0].status, 'passed');
			assert.deepEqual(event.payload.receiptHashes, [sha256(receipts[0])]);
		} else if (failedAcceptance) {
			assert.notEqual(receipts[0].status, 'passed');
			assert.equal(event, undefined);
		} else if (acceptance === 'none') {
			assert.equal(event.payload.receiptHashes.length,1);
		}
		const closures = reopened.quality.listClosures(runId);
		if (completed && !sliceFailed) {
			const [closure] = closures;
			assert.equal(closures.length, 1);
			assert.deepEqual(closure.selectedRevisions, [{ taskId, executionRevision: 0, patchHash: receipt.patchHash }]);
			assert.equal(closure.binding.treeSha, receipt.candidate.treeSha);
			assert.equal(closure.status, sliceEvidence ? 'reviewing' : 'verified');
			assert.deepEqual(closure.reviewOperationIds, []);
			if (sliceEvidence) {
				assert.equal(sliceReceipt.bindingHash, sha256(closure.binding));
				assert.deepEqual(closure.receiptHashes, [sha256(sliceReceipt)]);
				assert.deepEqual(sliceReceipt.dischargedObligationIds, hasSliceObligation ? ['visible', 'slice-visible'] : ['visible']);
			}
			const registry = reopened.quality.getWorktree(runId, closure.registryId);
			assert.equal(registry.bindingHash, sha256(closure.binding));
			if (acceptance === 'passed') {
				fs.writeFileSync(path.join(path.dirname(db), registry.relativePath, file), 'changed');
				await assert.rejects(again.startExternalTransition(active), /candidate-source-or-preparation-changed/);
			}
		} else {
			assert.deepEqual(closures, []);
			if (sliceFailed) assert.equal(sliceReceipt.status, 'failed');
		}
	}
	assert.equal(acceptanceRuns, evidenceTestFile ? (completed ? 2 : 1) : 0);
	assertVerifiedCount(interrupted ? 'interrupted' : 'ordinary', verified);
	assert.equal(launched, 1);
	assert.equal(registrations, 1);
	assert.equal(governor.calls.length, 0);
}
