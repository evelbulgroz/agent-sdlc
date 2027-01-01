import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runExportFixture } from '../cli/commands/run-export-fixture.ts';
import { exportRunFixture, fixtureStdoutHash, buildRunFixture, scrubText, serializeRunFixture } from '../cli/run-fixture-export.ts';
import { loadFixture, replayCandidateReceiptHashes, replayFinalCoverage, replayFinalReviewPacking } from './replay-run-fixture.mjs';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'replay-fixtures');
const FIXTURE = path.join(dir, 'frozen-run-21.json');
const RUN = JSON.parse(fs.readFileSync(FIXTURE, 'utf8')).runId;
// Optional: directory holding the original run directory; re-export equality runs only when it exists.
const SOURCE = process.env.AGENT_SDLC_FROZEN_RUN_DIR ?? '';

const base = () => ({
	runId: RUN, draft: { acceptanceCriteria: ['AC-01: x. Cases: AC-01.1: a.'] }, plan: { evidenceObligations: [{ obligationId: 'o', criterionId: 'AC-01', caseId: 'AC-01.1', extra: '/home/ulrik/secret' }] },
	closures: [{ binding: { approvedSpecHash: 'a', taskPlanHash: 'b', checkpointId: 'c', checkpointKind: 'slice', policyDigest: 'z' }, status: 'accepted', receiptHashes: ['r'] }],
	receiptFor: () => ({ status: 'passed', dischargedObligationIds: ['o'], hostname: 'box.local' }),
});

test('@ac AC-01 @case AC-01.1 paths, tokens, digests and unknown fields never reach the fixture', () => {
	const fixture = buildRunFixture({ ...base(), draft: { acceptanceCriteria: ['AC-01: see /home/ulrik/x and token=abc123 on box.local'] } });
	const text = serializeRunFixture(fixture);
	assert.equal(/\/home\/ulrik/u.test(text), false);
	assert.equal(text.includes('abc123'), false);
	assert.equal(text.includes('box.local'), false);
	assert.equal(text.includes('policyDigest') || text.includes('extra') || text.includes('hostname'), false);
	assert.match(scrubText('ghp_abcdefghijklmnop12'), /redacted/u);
});

test('@ac AC-02 @case AC-02.1 an oversized fixture fails export', () => {
	const big = base();
	big.draft.acceptanceCriteria = ['AC-01: ' + 'x'.repeat(210 * 1024)];
	assert.throws(() => serializeRunFixture(buildRunFixture(big)), /exceeds/u);
});

test('@ac AC-02 @case AC-02.2 a fixture missing a required field fails replay', () => {
	const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'fx-')), 'f.json');
	fs.writeFileSync(file, JSON.stringify({ runId: 'x' }));
	assert.throws(() => loadFixture(file), /missing/u);
	fs.rmSync(path.dirname(file), { recursive: true });
});

test('@ac AC-03 @case AC-03.1 the last closure alone leaves obligations undischarged, the union discharges them', () => {
	const fixture = loadFixture(FIXTURE);
	const { hashes, last } = replayCandidateReceiptHashes(fixture);
	const lastOnly = replayFinalCoverage(fixture, { receiptHashes: last.receiptHashes });
	assert.ok(lastOnly.some((failure) => failure.code === 'OBLIGATION_NOT_DISCHARGED'));
	assert.deepEqual(replayFinalCoverage(fixture, { receiptHashes: hashes }), []); // AC-03.2 (receipt aggregation half)
});

test('@ac AC-03 @case AC-03.3 the kept criteria and obligation index pack into the final review prompt', () => {
	const fixture = loadFixture(FIXTURE);
	const packing = replayFinalReviewPacking(fixture, path.resolve(dir, '..', '..'));
	assert.equal(packing.fits, true);
	assert.ok(packing.byteCount > 0 && packing.byteCount <= packing.maxBytes);
});

test('@ac AC-04 @case AC-04.1 the committed stdout hash matches the frozen fixture', () => {
	const expected = fs.readFileSync(path.join(dir, 'frozen-run-21.stdout.sha256'), 'utf8').trim();
	assert.equal(fixtureStdoutHash(fs.readFileSync(FIXTURE, 'utf8')), expected);
});

test('@ac AC-04 @case AC-04.2 re-export equals the frozen fixture when the source run directory still exists', (t) => {
	if (!SOURCE || !fs.existsSync(SOURCE)) { t.skip(`source run directory not available (set AGENT_SDLC_FROZEN_RUN_DIR)`); return; }
	assert.equal(exportRunFixture(SOURCE, RUN), fs.readFileSync(FIXTURE, 'utf8'));
});

test('@ac AC-01 @case AC-01.4 run export-fixture refuses a missing run and requires --run', () => {
	const parsed = values => ({ values: new Map(Object.entries(values)), booleans: new Set() });
	assert.throws(() => runExportFixture(parsed({}), { rootDir: dir }), { code: 'INVALID_INPUT' });
	assert.throws(() => runExportFixture(parsed({ '--run': 'x', '--run-dir': path.join(dir, 'absent') }), { rootDir: dir }), { code: 'INVALID_INPUT' });
});
