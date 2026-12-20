import { z } from 'zod';
import { HASH_PATTERN, sha256 } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';
import { CriticReviewAdapter } from '../review/critic-review.ts';
import { reserveObligatedCallbacks } from '../review/obligation-case-excerpt.ts';

type Governor = NonNullable<NonNullable<ConstructorParameters<typeof CriticReviewAdapter>[0]>['governor']>;
const packageEvidenceSchema = z.strictObject({
	candidateDigest: z.string().regex(HASH_PATTERN),
	caseIds: z.array(z.string().regex(/^AC-\d+\.\d+$/u)).min(1).max(128),
	checks: z.array(z.strictObject({
		taskId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
		exitCode: z.literal(0),
		assertionsPassed: z.number().int().positive(),
	})).min(1).max(64),
});

/** Build the same candidate-bound QA call for the rehearsal and the live reviewer. */
export async function reviewPilotTaskCandidate({
	runId, governor, worktreeDir, reviewDir, measureCandidate, scope, diff, acceptanceCriteria, touchedFiles,
	packageEvidence, expectedCases, taskIds, route, settlementHash,
}: {
	runId: string;
	governor: Governor;
	worktreeDir: string;
	reviewDir: string;
	measureCandidate: () => string;
	scope: readonly string[];
	diff: string;
	acceptanceCriteria: readonly string[];
	touchedFiles: readonly { path: string; content: string }[];
	packageEvidence: unknown;
	expectedCases: readonly string[];
	taskIds: readonly string[];
	route: { routeId: string; vendor: string; model: string };
	settlementHash: (operationId: string) => string | undefined;
}) {
	const evidence = packageEvidenceSchema.safeParse(packageEvidence);
	const candidateDigest = measureCandidate();
	if (!evidence.success || scope.length === 0 || evidence.data.candidateDigest !== candidateDigest ||
		new Set(evidence.data.caseIds).size !== evidence.data.caseIds.length ||
		sha256(evidence.data.caseIds.toSorted()) !== sha256(expectedCases.toSorted()) ||
		sha256(evidence.data.checks.map(check => check.taskId)) !== sha256(taskIds) ||
		touchedFiles.some(file => !scope.includes(file.path)) || !acceptanceCriteria.length) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot QA needs the approved candidate, package checks and case evidence');
	}
	const testExcerpts = reserveObligatedCallbacks(evidence.data.caseIds, touchedFiles, 20_480);
	const { caseIds, checks } = evidence.data;
	const testOutput = JSON.stringify({ candidateDigest, paths: scope, packageEvidence: { caseIds, checks } });
	const artifactHash = sha256({ diff, acceptanceCriteria, testOutput, testExcerpts });
	const critic = new CriticReviewAdapter({ rootDir: worktreeDir, reviewBaseDir: reviewDir, governor });
	const result = await critic.executeReview({
		runId, phase: 'qa', generation: 0, scope: artifactHash, authorVendors: ['openai'], acceptanceCriteria,
		diff, touchedFiles, testExcerpts, testOutput, artifactHash, groundingRootDir: worktreeDir,
		preferredRouteIds: [route.routeId], requireUntruncatedInput: true, requireCanonicalReviewer: true,
	});
	const hash = settlementHash(result.operationId);
	if (!hash || !HASH_PATTERN.test(hash) || result.reviewerVendor !== route.vendor || result.reviewerModel !== route.model ||
		result.artifactHash !== artifactHash || measureCandidate() !== candidateDigest) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Pilot QA response does not match the candidate, settled operation or independent reviewer');
	}
	return {
		status: result.status, vendor: result.reviewerVendor, model: result.reviewerModel, candidateDigest, artifactHash,
		caseIds: evidence.data.caseIds, operationId: result.operationId, settlementHash: hash,
		packageEvidence: { evidenceHash: sha256(evidence.data), caseIds },
	};
}
