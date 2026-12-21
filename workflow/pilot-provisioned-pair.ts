import { SdlcError } from '../policy/errors.ts';
import { ProductObligationsDocumentSchema } from '../policy/product-quality-plan.ts';
import { preparePilotCandidateHandoff } from './pilot-candidate-handoff.ts';
import { withApprovedPilotCandidates } from './pilot-candidate-provision.ts';
import { runLivePilotTaskPair } from './pilot-live-task-pair.ts';
import { bindPilotPackageObligations, collectPilotPackageEvidence } from './pilot-package-evidence.ts';
import { preparePilotTaskLaunchGrant } from './pilot-task-launch.ts';

type Launch = Parameters<typeof withApprovedPilotCandidates>[0];
type Provisioned = Parameters<Parameters<typeof withApprovedPilotCandidates>[1]>[0];
type Pair = Parameters<typeof runLivePilotTaskPair>[0];
type ReviewEvidence = Pair['reviewEvidence'];
type TrustedRuntime = Pick<Pair, 'owner' | 'measureSources' | 'prepareTask' | 'roleRegistry' | 'artifactStore'> & {
	reviewEvidence(...input: Parameters<ReviewEvidence>): Promise<
		Omit<Awaited<ReturnType<ReviewEvidence>>, 'expectedCases' | 'packageEvidence'> & {
			receipts: Parameters<typeof collectPilotPackageEvidence>[0]['receipts'];
		}>;
};

/** Internal composition; the fixed host package runner and source-pin loader are supplied by the launcher. */
export async function runProvisionedPilotTaskPair({
	obligations, signal, createRuntime, handoffDirectory, ...launch
}: Launch & {
	obligations: unknown;
	signal: AbortSignal;
	handoffDirectory?: string;
	createRuntime(workspace: Provisioned): Promise<TrustedRuntime>;
}) {
	signal.throwIfAborted();
	const { grant, approvalHash } = preparePilotTaskLaunchGrant(launch.input);
	const { planning } = grant.activation;
	const product = ProductObligationsDocumentSchema.safeParse(obligations);
	if (launch.approvedHash !== approvalHash || !grant.codexTaskReservations || planning.schemaVersion !== '2.0.0' || !product.success) {
		throw new SdlcError('AUTHORIZATION_INVALID', 'Provisioned pair requires approved reservations and obligations');
	}
	bindPilotPackageObligations(planning, product.data);
	const handoff = handoffDirectory === undefined ? undefined : preparePilotCandidateHandoff(handoffDirectory, launch.rootDir);
	return withApprovedPilotCandidates({ ...launch, input: grant }, async workspace => {
		signal.throwIfAborted();
		const runtime = await createRuntime(workspace);
		const report = await runLivePilotTaskPair({
			...runtime, ...launch, input: grant, signal, candidates: workspace.candidates, gitCli: workspace.gitCli,
			async reviewEvidence(authorized, candidateDigest) {
				const { receipts, ...evidence } = await runtime.reviewEvidence(authorized, candidateDigest);
				return { ...evidence, ...collectPilotPackageEvidence({ planning, obligations: product.data, candidateDigest, receipts }) };
			},
		});
		if (!handoff) return report;
		try {
			const bundleHash = handoff({ grant, approvalHash, report, candidates: workspace.candidates });
			return { ...report, candidateHandoff: bundleHash ? { status: 'retained' as const, bundleHash } :
				{ status: 'no-qa-passed-candidate' as const } };
		} catch {
			// A local export failure must not discard the already durable governor and QA receipt.
			return { ...report, candidateHandoff: { status: 'unavailable' as const } };
		}
	});
}
