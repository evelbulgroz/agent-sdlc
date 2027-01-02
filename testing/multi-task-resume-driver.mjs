import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli } from '../cli/cli.ts';
import { commandBindingHash, commandScope } from '../host/command-evidence.ts';
import { sha256 } from '../policy/contracts.ts';
import { checkpointState } from './cli-test-support.ts';
import { create, declaration, newPath } from './pinned-codex-setup-fixture.mjs';
import { citedCandidateTest } from './pinned-preflight-fixture.mjs';
import { SILENT_STREAMS } from './shell-driver-support.ts';

export const NEXT_PATH = 'src/next.ts';
export const EXTRA_CRITERIA = ['AC-02: Next value is visible. Given a value. Then it is visible. Cases: AC-02.1: Read next value.'];
export const NEXT_SPEC = 'src/b.spec.mjs';
const nextTest = "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\n" +
	"test('next value @ac AC-02 @case AC-02.1', () => { assert.equal(true, true); });\n";

// Two vertical slices with one task each; the caller must also copy EXTRA_CRITERIA to input.extraCriteria so the approved draft lists AC-02.
export function configureTwoVerticalPlan(plan) {
	const [first, second] = plan.tasks;
	const [obligation] = plan.evidenceObligations;
	const [adapter] = plan.adapterBindings;
	const spec = obligation.testCases[0].file;
	adapter.caseIdentity = 'case-file-criterion';
	adapter.packageRoot = 'src';
	adapter.commandSha256 = commandBindingHash(adapter.argv, adapter.executable.sha256, adapter.pins, [], commandScope(adapter));
	obligation.owner.id = first.taskId;
	obligation.implementationPaths = [newPath];
	obligation.adapterBindingHash = sha256(adapter);
	first.acceptanceCriteria = ['AC-01'];
	first.implementation = declaration([create(newPath), create(spec)]);
	first.authoredPaths = [newPath, spec];
	const [firstSlice, secondSlice] = plan.slices;
	firstSlice.kind = 'vertical';
	firstSlice.acceptanceCriteria = ['AC-01'];
	secondSlice.kind = 'vertical';
	secondSlice.acceptanceCriteria = ['AC-02'];
	second.acceptanceCriteria = ['AC-02'];
	second.implementation = declaration([create(NEXT_PATH), create(NEXT_SPEC)]);
	second.authoredPaths = [NEXT_PATH, NEXT_SPEC];
	plan.evidenceObligations.push({
		...obligation, obligationId: 'next-visible', criterionId: 'AC-02', caseId: 'AC-02.1', owner: { kind: 'task', id: second.taskId },
		implementationPaths: [NEXT_PATH], testCases: [{ file: NEXT_SPEC, caseKey: 'next-visible' }],
	});
	plan.evidenceObligations.push({
		...obligation, obligationId: 'slice-visible', caseId: 'AC-01.2',
		owner: { kind: 'slice', id: firstSlice.sliceId }, testCases: [{ file: spec, caseKey: 'slice-visible' }],
	});
	return spec;
}

async function call(url, token, name, args) {
	const reply = await fetch(url, {
		method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
	});
	return JSON.parse((await reply.json()).result.content[0].text);
}

/** Scripted segment per task. `fault` applies to the second task only: stale-completion, stale-edit or open-lease. */
export function perTaskSegment({ authorizeTask, authorizeRecovery, bridge }, state, spec, fault) {
	const recorded = new Map();
	return {
		async executeTaskSegment(request, signal) {
			const { lease, implementationBindingRef } = request;
			assert.equal(authorizeTask(state.registered, request), true);
			const { url, token } = await bridge.connect(lease, fault === 'stale-edit' ? 4 : 2, signal);
			const initial = JSON.parse(/Initial candidate revision: (.+)/u.exec(request.prompt)[1]);
			const first = lease.taskId === 'enable-task';
			const propose = (target, content, expectedRevision) =>
				call(url, token, 'propose_edit', { expectedRevision, path: target, expectedBlob: null, content });
			const one = (await propose(first ? newPath : NEXT_PATH,
				first ? 'export const graphCandidate = true;\n' : 'export const next = true;\n', initial)).proposed;
			if (!first && fault === 'stale-edit') state.staleEdit = await propose(NEXT_SPEC, 'export const stale = true;\n', initial);
			const proposed = (await propose(first ? spec : NEXT_SPEC, first ? citedCandidateTest : nextTest, one)).proposed;
			assert.equal(proposed.sequence, 2);
			if (!first && fault === 'open-lease') throw new Error('injected loss with the lease left open');
			const acknowledgement = await bridge.revokeAndDrain(lease, signal);
			const record = {
				schemaVersion: '1.0.0', runId: lease.runId, taskId: lease.taskId, operationId: lease.operationId, attemptId: lease.attemptId,
				candidateRevision: !first && fault === 'stale-completion' ? 'f'.repeat(64) : lease.initialRevision,
				transport: 'cli-segment', requestedRouteId: state.registered.routeId, actualRouteId: state.registered.routeId,
				status: 'completed', reason: 'completed', synthetic: true, quiescent: true, financialHoldMicrousd: 0, reservationMicrousd: 60, startedAtMs: 1,
				identity: { canonicalVendor: 'openai', model: 'fixture-model', modelCoverage: 'complete' },
				usage: { kind: 'complete', estimateMicrousd: 10 },
				closure: { bridge: acknowledgement, processDigest: 'a'.repeat(64) },
			};
			recorded.set(lease.operationId, record);
			assert.equal(authorizeRecovery(implementationBindingRef, lease.operationId), false);
			return { ...record, proposal: { kind: 'complete', summary: 'Updated fixture candidate.' } };
		},
		async inspectImplementationOperation(ref, id) {
			assert.equal(authorizeRecovery(ref, id), true);
			return recorded.get(id);
		},
	};
}

// The shared acceptance and QA fixtures know only the first task's case: add the second task's cited case to the
// acceptance report once the snapshot contains its test, and pass every slice QA without the first slice's prompt assertions.
function adaptSharedFixtures(runtimeOptions) {
	const qualification = runtimeOptions.frozenRouteWorkspace.codexCandidateQualification;
	qualification.qaGovernor = { synthetic: true, async execute(request) {
		assert.equal(request.profile, 'critic-review');
		return { operationId: request.operationId, output: { status: 'PASS', findings: [] },
			route: { canonicalVendor: 'anthropic', model: 'fixture-critic' } };
	} };
	const runner = qualification.acceptanceRunner;
	qualification.acceptanceRunner = async args => {
		const result = await runner(args);
		if (!fs.existsSync(path.join(args.snapshotDirectory, NEXT_SPEC))) return result;
		const extra = Buffer.from(`<testcase file="${NEXT_SPEC}" name="@ac AC-02 @case AC-02.1"/></testsuite>`);
		return { ...result, reportBytes: Buffer.concat([Buffer.from(result.reportBytes.toString().replace('</testsuite>', '')), extra]) };
	};
}

/** Runs the production `resume` command until the run stops moving or `maxHops` is reached; returns one observation per hop. */
export async function resumeHops({ runtimeOptions, runId, started, frozen, store, counts, maxHops = 4 }) {
	adaptSharedFixtures(runtimeOptions);
	await checkpointState(started, frozen);
	const hops = [];
	for (let hop = 0; hop < maxHops; hop++) {
		const outcome = await runCli(['resume', '--run', runId], { ...runtimeOptions, streams: SILENT_STREAMS });
		const run = store.getRun(runId);
		hops.push({
			outcome, state: run.state, launched: counts().launched,
			tasks: store.getTaskPlan(runId).tasks.map(task => task.status),
		});
		if (run.state === 'READY_FOR_GIT_APPROVAL') break;
	}
	return hops;
}
