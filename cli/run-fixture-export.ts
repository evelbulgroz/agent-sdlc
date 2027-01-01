import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256 } from '../policy/contracts.ts';
import { RuntimeStore } from '../persistence/runtime-store.ts';

export const FIXTURE_SCHEMA = 'run-fixture/1';
export const FIXTURE_MAX_BYTES = 200 * 1024;

export interface RunFixture {
	readonly schema: typeof FIXTURE_SCHEMA;
	readonly runId: string;
	readonly approvedSpecHash: string;
	readonly taskPlanHash: string;
	readonly acceptanceCriteria: readonly string[];
	readonly obligations: readonly { obligationId: string; criterionId: string; caseId: string | null }[];
	readonly closures: readonly { checkpointId: string; checkpointKind: string; status: string; receiptHashes: readonly string[] }[];
	readonly receipts: readonly { receiptHash: string; status: string; dischargedObligationIds: readonly string[] }[];
}

const ABSOLUTE_PATH = /(?:^|[\s"'(])\/(?:home|mnt|tmp|Users|var|root|etc|opt)\/[^\s"')]*/gu;
const CREDENTIAL = /\b(?:sk|ghp|gho|github_pat|npm)_[A-Za-z0-9_]{12,}\b|(?:token|secret|password|api[_-]?key)\s*[=:]\s*\S+/giu;
const HOSTNAME = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal|lan)\b/giu;

/** Free text is the only place an unlisted value could ride along; structured fields are picked by name. */
export function scrubText(text: string): string {
	return text.replace(ABSOLUTE_PATH, (match) => `${match.startsWith('/') ? '' : match[0]}[path]`).replace(CREDENTIAL, '[redacted]').replace(HOSTNAME, '[host]');
}

const str = (value: unknown, field: string): string => {
	if (typeof value !== 'string' || !value) throw new Error(`run fixture source is missing ${field}`);
	return value;
};

/** Builds the allowlisted fixture: each kept field is copied by name, so unknown fields cannot leak. */
export function buildRunFixture(source: {
	runId: string; draft: { acceptanceCriteria?: unknown }; plan: { evidenceObligations?: unknown };
	closures: readonly { binding: { approvedSpecHash?: unknown; taskPlanHash?: unknown; checkpointId?: unknown; checkpointKind?: unknown }; status?: unknown; receiptHashes?: unknown }[];
	receiptFor: (hash: string) => { status?: unknown; dischargedObligationIds?: unknown } | null;
}): RunFixture {
	const criteria = source.draft.acceptanceCriteria;
	if (!Array.isArray(criteria)) throw new Error('run fixture source is missing acceptanceCriteria');
	const obligations = source.plan.evidenceObligations;
	if (!Array.isArray(obligations)) throw new Error('run fixture source is missing evidenceObligations');
	const [first] = source.closures;
	if (!first) throw new Error('run fixture source has no closures');
	const receiptHashes = [...new Set(source.closures.flatMap((closure) => (Array.isArray(closure.receiptHashes) ? closure.receiptHashes as string[] : [])))];
	const fixture: RunFixture = {
		schema: FIXTURE_SCHEMA,
		runId: source.runId,
		approvedSpecHash: str(first.binding.approvedSpecHash, 'approvedSpecHash'),
		taskPlanHash: str(first.binding.taskPlanHash, 'taskPlanHash'),
		acceptanceCriteria: criteria.map((entry) => scrubText(str(entry, 'acceptanceCriteria entry'))),
		obligations: obligations.map((entry: Record<string, unknown>) => ({
			obligationId: str(entry.obligationId, 'obligationId'), criterionId: str(entry.criterionId, 'criterionId'),
			caseId: typeof entry.caseId === 'string' ? entry.caseId : null,
		})),
		closures: source.closures.map((closure) => ({
			checkpointId: str(closure.binding.checkpointId, 'checkpointId'), checkpointKind: str(closure.binding.checkpointKind, 'checkpointKind'),
			status: str(closure.status, 'closure status'), receiptHashes: Array.isArray(closure.receiptHashes) ? closure.receiptHashes as string[] : [],
		})),
		receipts: receiptHashes.map((receiptHash) => {
			const receipt = source.receiptFor(receiptHash);
			if (!receipt) throw new Error('run fixture source is missing a receipt');
			return {
				receiptHash, status: str(receipt.status, 'receipt status'),
				dischargedObligationIds: Array.isArray(receipt.dischargedObligationIds) ? receipt.dischargedObligationIds as string[] : [],
			};
		}),
	};
	return fixture;
}

export function serializeRunFixture(fixture: RunFixture): string {
	const text = `${JSON.stringify(fixture, null, '\t')}\n`;
	if (Buffer.byteLength(text) > FIXTURE_MAX_BYTES) throw new Error(`run fixture exceeds ${FIXTURE_MAX_BYTES} bytes`);
	return text;
}

export const fixtureStdoutHash = (text: string): string => sha256(text);

/** Reads a (possibly pruned-soon) run directory through the production store, on a scratch copy of its database. */
export function exportRunFixture(runDir: string, runId: string): string {
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'run-fixture-'));
	try {
		for (const suffix of ['', '-wal', '-shm']) {
			const file = path.join(runDir, `runtime.sqlite${suffix}`);
			if (fs.existsSync(file)) fs.copyFileSync(file, path.join(scratch, `runtime.sqlite${suffix}`));
		}
		const store = new RuntimeStore(path.join(scratch, 'runtime.sqlite'));
		const run = store.getRun(runId) as { draftArtifact?: string } | null;
		if (!run?.draftArtifact) throw new Error('run fixture source is missing draftArtifact');
		const artifacts = path.join(runDir, 'artifacts');
		const read = (name: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(artifacts, name), 'utf8')) as Record<string, unknown>;
		const planName = fs.readdirSync(artifacts).find((name) => {
			const record = read(name);
			return record.runId === runId && Array.isArray(record.evidenceObligations);
		});
		if (!planName) throw new Error('run fixture source is missing the task plan artifact');
		const closures = store.quality.listClosures(runId).filter((closure) => closure.status === 'accepted');
		const fixture = buildRunFixture({
			runId, draft: read(`${run.draftArtifact}.json`), plan: read(planName), closures,
			receiptFor: (hash) => store.quality.getReceiptByHash(runId, hash),
		});
		return serializeRunFixture(fixture);
	} finally {
		fs.rmSync(scratch, { recursive: true, force: true });
	}
}
