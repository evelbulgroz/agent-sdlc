import fs from 'node:fs';
import { candidateReceiptHashes } from '../workflow/pinned-preflight-source.ts';
import { measureSpecPrompt } from '../review/critic-prompt.ts';
import { checkFinalObligationEvidence } from '../workflow/final-obligation-evidence.ts';

const REQUIRED = ['runId', 'approvedSpecHash', 'taskPlanHash', 'acceptanceCriteria', 'obligations', 'closures', 'receipts'];

export function loadFixture(file) {
	const fixture = JSON.parse(fs.readFileSync(file, 'utf8'));
	for (const field of REQUIRED) {
		if (fixture[field] === undefined || fixture[field] === null) throw new Error(`run fixture is missing ${field}`);
	}
	return fixture;
}

/** Re-runs the production coverage stages against recorded closures, receipts and obligations. */
export function replayFinalCoverage(fixture, { receiptHashes }) {
	const byHash = new Map(fixture.receipts.map((receipt) => [receipt.receiptHash, receipt]));
	return checkFinalObligationEvidence({
		acceptanceCriteria: fixture.acceptanceCriteria, obligations: fixture.obligations,
		receipts: receiptHashes.map((hash) => byHash.get(hash) ?? null),
	});
}

export function replayCandidateReceiptHashes(fixture) {
	const closures = fixture.closures.map((closure) => ({
		status: closure.status, receiptHashes: closure.receiptHashes,
		binding: { checkpointKind: closure.checkpointKind, approvedSpecHash: fixture.approvedSpecHash, taskPlanHash: fixture.taskPlanHash },
	}));
	const last = closures.at(-1);
	const runtime = { runtimeStore: { quality: { listClosures: () => closures } } };
	return { hashes: candidateReceiptHashes(runtime, fixture.runId, { closure: last }), last };
}

/** Packs the kept acceptance criteria and obligation index as the production spec-prompt packer does. */
export function replayFinalReviewPacking(fixture, rootDir) {
	const draft = { goal: 'replayed run', acceptanceCriteria: fixture.acceptanceCriteria };
	return measureSpecPrompt(draft, rootDir, fixture.taskPlanHash);
}
