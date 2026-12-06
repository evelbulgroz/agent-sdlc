import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../policy/contracts/primitives.ts';
import { InvocationRecordSchema } from '../policy/contracts/quality-evidence-schema.ts';
import { EvidenceReportError } from '../acceptance/report-formats.ts';
import { hashEvidenceBytes } from './evidence-files.ts';
import { executeEvidence } from './evidence-port.ts';
import { fixture } from './evidence-port-fixture.ts';

const diagnostic = {
	code: 'REPORT_SOURCE_MISMATCH', omittedMismatches: 0,
	mismatches: [{ file: 'src/check.spec.ts', criterionId: 'AC-01', caseId: 'AC-01.1', obligationId: 'obligation-1',
		candidates: [{ file: 'src/other.spec.ts', criterionIds: ['AC-01'], caseIds: ['AC-01.1'], problems: [] }],
		omittedCandidates: 0 }],
};
const report = Buffer.from('<testsuite><testcase file="src/other.spec.ts" name="@ac AC-01 @case AC-01.1"/></testsuite>');

test('@ac AC-03 @case AC-03.1 mismatch persists with its failed invocation and receipt', async () => {
	await fixture(async (f) => {
		f.behavior.run = async () => ({ exitCode: 0, cases: [], reportBytes: report,
			failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch: diagnostic });
		const first = await executeEvidence(f.request, f.registration, f.context, f.spawn, f.store);
		assert.equal(first.invocation.failureReason, 'REPORT_SOURCE_MISMATCH');
		assert.deepEqual(first.invocation.sourceMismatch, diagnostic);
		assert.equal(first.receipt.invocationRecordHash, sha256(first.invocation));
		assert.deepEqual(first.receipt.dischargedObligationIds, []);
		const replay = await executeEvidence(f.request, f.registration, f.context, f.spawn, f.store);
		assert.deepEqual(replay.invocation.sourceMismatch, diagnostic);
		assert.equal(f.runs(), 1);
	});
});

test('legacy invocation parsing leaves its canonical hash and absent diagnostic unchanged', async () => {
	await fixture(async (f) => {
		const result = await executeEvidence(f.request, f.registration, f.context, f.spawn, f.store);
		const parsed = InvocationRecordSchema.parse(result.invocation);
		assert.equal(Object.hasOwn(parsed, 'sourceMismatch'), false);
		assert.equal(sha256(parsed), result.receipt.invocationRecordHash);
	});
});

test('broker-thrown mismatch preserves report provenance and checks the candidate after execution', async () => {
	await fixture(async (f) => {
		f.behavior.run = async () => {
			const error = new EvidenceReportError('REPORT_SOURCE_MISMATCH', undefined, diagnostic);
			error.reportBytes = report;
			error.reportExitCode = 0;
			throw error;
		};
		const result = await executeEvidence(f.request, f.registration, f.context, f.spawn, f.store);
		assert.equal(result.invocation.failureReason, 'REPORT_SOURCE_MISMATCH');
		assert.equal(result.receipt.reportHash, hashEvidenceBytes(report));
		assert.deepEqual(result.observations.after, f.observation);
		assert.deepEqual(result.invocation.sourceMismatch, diagnostic);
	});
});

test('@ac AC-03 @case AC-03.3 forged or malformed diagnostics are omitted without changing failure reason', async () => {
	for (const invalid of [
		{ ...diagnostic, extra: 'raw report' },
		{ ...diagnostic, mismatches: [{ ...diagnostic.mismatches[0], obligationId: 'forged' }] },
		{ ...diagnostic, mismatches: [{ ...diagnostic.mismatches[0], candidates: [{ ...diagnostic.mismatches[0].candidates[0], file: 'bad\nfile' }] }] },
		{ ...diagnostic, mismatches: [{ ...diagnostic.mismatches[0], candidates: [{ ...diagnostic.mismatches[0].candidates[0], file: 'src/forged.spec.ts' }] }] },
		null,
	]) {
		await fixture(async (f) => {
			f.behavior.run = async () => ({ exitCode: 0, cases: [], reportBytes: report,
				failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch: invalid });
			const result = await executeEvidence(f.request, f.registration, f.context, f.spawn, f.store);
			assert.equal(result.invocation.failureReason, 'REPORT_SOURCE_MISMATCH');
			assert.equal(Object.hasOwn(result.invocation, 'sourceMismatch'), false);
			assert.equal(result.receipt.status, 'failed');
			assert.deepEqual(result.receipt.dischargedObligationIds, []);
		});
	}
});

test('@ac AC-07 @case AC-07.3 a later passing candidate does not change the earlier failed diagnosis', async () => {
	await fixture(async (f) => {
		let current = null;
		const completed = new Map();
		const store = {
			async reserve(record) { current = record.operationId; return { kind: 'reserved' }; },
			async started() {},
			async complete(completion) { completed.set(current, structuredClone(completion)); },
		};
		f.behavior.run = async () => ({ exitCode: 0, cases: [], reportBytes: report,
			failureReason: 'REPORT_SOURCE_MISMATCH', sourceMismatch: diagnostic });
		await executeEvidence(f.request, f.registration, f.context, f.spawn, store);
		const original = structuredClone(completed.get('op-1'));
		const nextTree = 'c'.repeat(40);
		const artifactDirectory = path.join(f.root, 'second-operation');
		fs.mkdirSync(artifactDirectory);
		const request = { ...f.request, operationId: 'op-2', artifactDirectory,
			binding: { ...f.request.binding, treeSha: nextTree } };
		const context = { ...f.context, artifactDirectory,
			observeSource: async () => ({ ...f.observation, treeSha: nextTree }) };
		f.behavior.run = async () => ({ exitCode: 0, cases: f.passedCases(), reportBytes: f.reportBytes });
		const next = await executeEvidence(request, f.registration, context, f.spawn, store);
		assert.equal(next.receipt.status, 'passed');
		assert.deepEqual(completed.get('op-1'), original);
		assert.deepEqual(original.invocation.sourceMismatch, diagnostic);
	});
});
