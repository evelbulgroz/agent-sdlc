import { z } from 'zod';
import { caseIdsInTitle } from '../acceptance/test-titles.ts';
import { HASH_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import type { PilotPlanningManifest } from '../policy/pilot-planning-manifest.ts';
import { ProductObligationsDocumentSchema } from '../policy/product-quality-plan.ts';

const reportSchema = z.object({
	success: z.literal(true),
	numPassedTests: z.number().int().positive(),
	numFailedTests: z.literal(0),
	testResults: z.array(z.object({
		name: z.string().max(4096),
		assertionResults: z.array(z.object({
			title: z.string().max(8192),
			status: z.enum(['passed', 'pending', 'skipped', 'todo', 'disabled']),
		})).max(20_000),
	})).min(1).max(5_000),
});

type Plan = Extract<PilotPlanningManifest, { schemaVersion: '2.0.0' }>;

function deny(reason: string): never {
	throw new SdlcError('AUTHORIZATION_INVALID', `Pilot package evidence: ${reason}`);
}

export function bindPilotPackageObligations(planning: Plan, obligations: unknown) {
	const product = ProductObligationsDocumentSchema.safeParse(obligations);
	if (!product.success || product.data.obligations.length > 128 ||
		sha256(product.data) !== planning.obligationsHash) return deny('expected the approved obligations within the pilot case limit');
	const cases = new Map<string, { taskId: string; file: string }>();
	for (const obligation of product.data.obligations) {
		const { caseId, ownerTaskId, testFile } = obligation;
		const task = planning.tasks.find(stage => stage.taskId === ownerTaskId);
		if (cases.has(caseId) || !task?.authoredPaths.includes(testFile)) return deny('case is duplicated or outside its approved owner scope');
		cases.set(caseId, { taskId: ownerTaskId, file: `/work/${testFile}` });
	}
	return cases;
}

/** Project trusted full-package receipts into QA evidence using the approved obligation document, not model output. */
export function collectPilotPackageEvidence({
	planning, obligations, candidateDigest, receipts,
}: {
	planning: Plan;
	obligations: unknown;
	candidateDigest: string;
	receipts: readonly { taskId: string; candidateDigest: string; exitCode: number | null; report: string }[];
}) {
	const cases = bindPilotPackageObligations(planning, obligations);
	if (!HASH_PATTERN.test(candidateDigest)) return deny('expected the candidate digest');
	if (receipts.length !== planning.tasks.length) return deny('expected a full-package receipt for every stage');
	const witnessed = new Set<string>();
	const checks = receipts.map((receipt, index) => {
		const { taskId, exitCode, report } = receipt;
		if (taskId !== planning.tasks[index]?.taskId || receipt.candidateDigest !== candidateDigest ||
			exitCode !== 0 || !report || Buffer.byteLength(report) > 16 * 1024 * 1024) {
			return deny('missing successful package exit or wrong stage or candidate');
		}
		let raw: unknown;
		try {
			raw = JSON.parse(report);
		} catch {
			return deny('package report is not valid JSON');
		}
		const parsed = reportSchema.safeParse(raw);
		if (!parsed.success) return deny('package report does not record a passing run');
		let assertionsPassed = 0;
		for (const suite of parsed.data.testResults) {
			for (const { status, title } of suite.assertionResults) {
				if (status !== 'passed') continue;
				assertionsPassed += 1;
				for (const caseId of caseIdsInTitle(title)) {
					const expected = cases.get(caseId);
					if (expected?.taskId !== taskId || expected.file !== suite.name) continue;
					if (witnessed.has(caseId)) return deny('approved case appears more than once in its package report');
					witnessed.add(caseId);
				}
			}
		}
		if (assertionsPassed !== parsed.data.numPassedTests) return deny('package report test count does not match');
		return { taskId, exitCode, assertionsPassed };
	});
	const expectedCases = [...cases.keys()];
	if (expectedCases.some(id => !witnessed.has(id))) return deny('approved case did not pass in its exact test file');
	return { expectedCases, packageEvidence: { candidateDigest, caseIds: expectedCases, checks } };
}
