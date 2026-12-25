import { normalizedOperationInput } from '@evelbulgroz/model-usage-govenor/policy';
import { loadHostProfile } from '../host/host-profile.ts';
import { assertAuthoritativeInputSafe } from '../persistence/artifacts.ts';
import type { RuntimeState } from '../policy/contracts.ts';
import { ExactImplementationPathSchema } from '../policy/contracts/implementation-declaration.ts';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { isSecretOrExcludedPath } from '../policy/secret-paths.ts';
import type { ReviewerAttemptGuard } from '../review/review-execution.ts';
import { readRegisteredImplementationBinding } from './frozen-route-registration.ts';
import type { WorkflowRuntimeLike } from './node-helpers.ts';
import { authorizeRegisteredApiOperation, preparePinnedReviewerApi } from './pinned-api-authority.ts';
import { getSelectedApproval } from './pinned-authorization.ts';

export function preparePinnedReview(runtime: WorkflowRuntimeLike, snapshot: Readonly<RuntimeState>) {
	if (!snapshot.implementationSelectionHash) return null;
	const approval = getSelectedApproval(runtime, snapshot);
	const store = runtime.runtimeStore;
	readRegisteredImplementationBinding(store, snapshot, runtime.now());
	const generation = snapshot.activeGeneration == null ? null : store.getGeneration(snapshot.runId, snapshot.activeGeneration);
	if (snapshot.state !== 'REVIEWING_GENERATION' || !generation ||
		generation.baseCommitSha !== approval.baseCommitSha || generation.targetTreeSha !== snapshot.targetTreeSha) {
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned review requires the current materialized candidate');
	}
	const secretPaths = loadHostProfile(runtime.rootDir).policy?.secretPaths ?? [];
	const args = ['--no-replace-objects', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none'];
	const objects = [generation.baseCommitSha, generation.targetTreeSha, '--'];
	const read = (flags: string[]) => {
		const raw = runtime.gitCli('git', [...args, ...flags, ...objects], {
			cwd: runtime.rootDir, maxBuffer: PACKET_MAX_BYTES,
			env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
		});
		return typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
	};
	let diff: string;
	try {
		const names = read(['--name-only', '-z']);
		const paths = names ? names.slice(0, -1).split('\0') : [];
		if ((names && !names.endsWith('\0')) || paths.some(file =>
			!ExactImplementationPathSchema.safeParse(file).success || isSecretOrExcludedPath(file, secretPaths) ||
			!generation.taskOwnedPaths.includes(file) ||
			!approval.allowedPathPrefixes.some(prefix => file === prefix || file.startsWith(`${prefix}/`)))) {
			throw new SdlcError('POLICY_VIOLATION', 'Pinned review candidate contains changes outside its approved ownership');
		}
		diff = read([]);
		assertAuthoritativeInputSafe(diff, 'Pinned review diff');
	} catch (cause) {
		if (cause instanceof SdlcError) throw cause;
		throw new SdlcError('OPERATION_NOT_PERMITTED', 'Could not load the immutable pinned review diff', {}, { cause });
	}
	const guardAttempt: ReviewerAttemptGuard = (request, cached) => {
		if (cached) {
			const normalized = normalizedOperationInput(request);
			if (!authorizeRegisteredApiOperation(store, normalized, runtime.now())) {
				throw new SdlcError('STORE_RECONCILIATION_FAILED', 'Cached pinned review does not match its API intent');
			}
			return { ...normalized };
		}
		const prepared = preparePinnedReviewerApi(store, snapshot, request, runtime.now());
		if (prepared.disposition !== 'recorded') {
			throw new SdlcError('OPERATION_NOT_PERMITTED', 'Pinned review was already recorded and must be reconciled before continuing', {
				reason: 'REGISTERED_REVIEW_RECOVERY_REQUIRED', operationId: request.operationId,
			});
		}
		return { ...prepared.request };
	};
	return { approval, diff, guardAttempt };
}
