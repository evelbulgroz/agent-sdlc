import '../../use-fixture-monorepo.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RepositoryModelGovernor } from '../../../adapters/model-governor.ts';
import { buildPilotPreview } from '../../../cli/commands/pilot-preview.ts';
import { createLocalEvidenceSpawn } from '../../../cli/local-evidence-spawn.ts';
import { loadStartObligations, productObligationsPath, writeProductObligations } from '../../../cli/product-obligations-file.ts';
import { buildPilotBaseBrief } from '../../../execution/pilot-base-brief.ts';
import { computeWorktreeDigest } from '../../../execution/minimal-verification.ts';
import { verifyPilotFixtureCompletion } from '../../../execution/pilot-fixture-acceptance.ts';
import { createDefaultAuthorizationEnvelope } from '../../../policy/authorization.ts';
import { sha256 } from '../../../policy/contracts/primitives.ts';
import { hashPilotActivationManifest, pilotActivationRegistration } from '../../../policy/pilot-activation-manifest.ts';
import { pilotAttemptBoundEvent, pilotContributionEvent, pilotLineageStartedEvent, pilotOperationId } from '../../../review/pilot-author-lineage.ts';
import { preparePilotActivation } from '../../../workflow/pilot-activation.ts';
import { assertOrdinaryDispatchPermitted, readVerifiedPilotPlanningBinding } from '../../../workflow/pilot-dispatch-guard.ts';
import { parseTaskManifest } from '../../../workflow/specification.ts';
import { resolveTaskWorktreeDir, resolveWorktreeDir } from '../../../workflow/worktrees.ts';
import { reachSpecApproved } from '../../graph-fixtures.ts';
import { makeRealGraphFixture } from '../../real-graph-fixture.ts';
import { executeNativeFixture, nativeFixtureLaunchHash } from './codex-native-owner.mjs';
import { criterion, edits, note, obligationsFile, oracle, pkg, policyPath, proposal, seedActivationBase, taskManifest, testArgv } from './pilot-activation-inputs.mjs';
import { buildRehearsalReceipt, collectArmEvidence } from './pilot-activation-receipt.mjs';
import { apiProposalSchema, applyApiProposal } from './pilot-api-proposal.mjs';
import { loadGovernorPilot, segmentFixture } from './pilot-recovery-owner.mjs';

const [binary, codeModeHost, governorRoot, version, binaryHash, hostHash] = process.argv.slice(2);
const pins = { binary, codeModeHost, version, binaryHash, hostHash };
const governor = await loadGovernorPilot(governorRoot);
const { pilotEffectivePolicyHash } = await import(pathToFileURL(path.join(governorRoot, 'governor.ts')).href);
const bundledPolicy = path.join(governorRoot, 'policy/default-policy.json');
const model = 'gpt-6.2-sol';
const qa = { phase: 'qa', profile: 'critic-review', routeId: 'xai-grok-quality', model: 'grok-4.7', vendor: 'xai' };
const fakeUsage = { promptTokens: 12, completionTokens: 4, source: 'provider' };
const exec = (command, args, opts) => execFileSync(command, args, { ...opts, env: {} });
const armFixtures = {};
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-activation-'));

async function setup(arm) {
	const fixture = makeRealGraphFixture(`pilot-${arm}`, [proposal], {
		seedBase: root => seedActivationBase(root, bundledPolicy),
		evidenceSpawn: createLocalEvidenceSpawn(),
		canonicalRunDir: true,
	});
	armFixtures[arm] = fixture;
	const approved = await reachSpecApproved(fixture, fixture.defaultGoal, { authorVendor: 'anthropic', taskManifest, acceptance: criterion });
	const draft = fixture.artifacts.readJson(approved.draftArtifact);
	const inputs = {
		rootDir: fixture.rootDir, baseCommitSha: fixture.baseCommitSha, draft,
		taskManifest: parseTaskManifest(JSON.stringify(taskManifest)),
	};
	const admitted = loadStartObligations({ ...inputs, obligationsFile });
	const { manifest: planning } = buildPilotPreview({ ...inputs, admitted });
	fs.mkdirSync(path.dirname(productObligationsPath(fixture.rootDir, fixture.runId)), { recursive: true });
	writeProductObligations(fixture.rootDir, fixture.runId, admitted.document);
	return { fixture, approved, planning, qualityPlan: admitted.qualityPlan };
}

function measuredTree(fixture, worktreeDir, index) {
	const git = args => fixture.gitCli('git', args, {
		cwd: worktreeDir, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: index },
	}).trim();
	git(['read-tree', fixture.baseCommitSha]);
	git(['add', '--', note, oracle]);
	return git(['write-tree']);
}

async function runArm(arm, context, manifest, ledger, governorOptions) {
	const { fixture, approved, qualityPlan, planning } = context;
	const { runId, rootDir, gitCli, store, artifacts, runtime } = fixture;
	const refs = () => gitCli('git', ['show-ref', '--head'], { cwd: rootDir, encoding: 'utf8' });
	const initialRefs = refs();
	const manifestHash = hashPilotActivationManifest(manifest);
	const { scopeId, deadlineAtMs, registrationHash } = manifest.budget;
	const approval = { manifestHash, arm, runId };
	const apiRoute = { ...manifest.api, phase: 'implementation' };
	const port = new RepositoryModelGovernor({
		governorPath: path.join(governorRoot, 'governor.ts'), executeOptions: governorOptions,
		pilotApi: { scopeId, registrationHash, routes: [apiRoute, qa].map(({ phase, profile, routeId }) => ({ phase, profile, routeId })) },
	});
	const auth = createDefaultAuthorizationEnvelope({ ...planning, rootDir, runId, qualityPlan, maxSemanticRepairs: 0 });
	const execCli = runtime.execCli;
	runtime.execCli = (command, args, opts) => {
		if (command === 'pnpm' && args.join(' ') === `--filter ${pkg} test`) {
			return exec(testArgv[0], testArgv.slice(1), { ...opts, encoding: 'utf8' });
		}
		if (command === 'pnpm' && args.includes('agent:verify')) {
			assert.match(exec(testArgv[0], testArgv.slice(1), { cwd: opts.cwd, encoding: 'utf8', timeout: 5000 }), /ok 1 - note-enabled/);
		}
		return execCli(command, args, opts);
	};
	let accepted;
	let activationRejection;
	let author;
	let dispatchError;
	let brief;
	const ordinary = fixture.governor.execute.bind(fixture.governor);
	fixture.governor.getRunUsageLedger = port.getRunUsageLedger.bind(port);
	fixture.governor.getRunOperations = port.getRunOperations.bind(port);
	fixture.governor.execute = async (request) => {
		if (request.attribution?.phase !== 'qa') return ordinary(request);
		const current = store.getRun(runId);
		assert.equal(readVerifiedPilotPlanningBinding(runtime, current)?.activation.manifestHash, manifestHash);
		assert.ok(request.routingConstraints?.excludedVendors.includes(author.canonicalVendor));
		return port.execute(request);
	};
	async function implement(request) {
		const snapshot = store.getRun(runId);
		const params = { input: manifest, approval, snapshot, rootDir, gitCli, now: new Date() };
		assert.throws(() => preparePilotActivation({ ...params, approval: { ...approval, runId: manifest[arm === 'api' ? 'codex' : 'api'].runId } }),
			{ code: 'AUTHORIZATION_INVALID' });
		const prepared = preparePilotActivation(params);
		assert.equal(prepared.status, 'offline-only');
		store.recordEvent(prepared.event);
		assert.throws(() => readVerifiedPilotPlanningBinding({ ...runtime, now: () => new Date(deadlineAtMs) }, snapshot),
			{ code: 'AUTHORIZATION_INVALID', message: /deadline has elapsed/ });
		assert.throws(() => assertOrdinaryDispatchPermitted(runtime, snapshot), { code: 'OPERATION_NOT_PERMITTED' });
		const binding = readVerifiedPilotPlanningBinding(runtime, snapshot);
		assert.equal(binding?.activation.manifestHash, manifestHash);
		assert.equal(binding.arm, arm);
		activationRejection = true;
		const plan = store.getTaskPlan(runId);
		const [task] = plan.tasks;
		const worktreeDir = task.worktreeSubdir === 'worktree'
			? resolveWorktreeDir(runId, rootDir, 'worktree') : resolveTaskWorktreeDir(runId, task.taskId, rootDir);
		const baseTreeSha = gitCli('git', ['rev-parse', `${fixture.baseCommitSha}^{tree}`], { cwd: rootDir, encoding: 'utf8' }).trim();
		const anchor = { scopeId, taskId: task.taskId, baseTreeSha, taskPlanHash: snapshot.taskPlanHash, approvedSpecHash: snapshot.approvedSpecHash };
		store.recordEvent(pilotLineageStartedEvent(snapshot, anchor));
		const operationId = pilotOperationId(runId, anchor, 1);
		brief = buildPilotBaseBrief(artifacts.readJson(snapshot.draftArtifact), plan, planning.obligationsHash);
		const segment = { ...segmentFixture(), prompt: JSON.stringify(brief) };
		const apiPrompt = arm === 'api' ? JSON.stringify({
			brief, files: manifest.readablePaths.map(file => {
				const source = gitCli('git', ['show', `${fixture.baseCommitSha}:${file}`], { cwd: rootDir });
				return { path: file, content: source.toString('utf8'), hash: createHash('sha256').update(source).digest('hex') };
			}),
		}) : null;
		const candidateBindingHash = computeWorktreeDigest(worktreeDir, [note, oracle]);
		const inputHash = arm === 'codex'
			? governor.codexPilotInputHash(segment, model, candidateBindingHash, manifest.codex.launchConfigHash)
			: sha256({ prompt: apiPrompt, schema: apiProposalSchema, candidateBindingHash, model });
		store.recordEvent(pilotAttemptBoundEvent(snapshot, anchor, { attempt: 1, parentTreeSha: baseTreeSha, inputHash }));
		let output;
		let fence;
		if (arm === 'codex') {
			const native = await executeNativeFixture({
				pins, governor, ledger, scopeId, segment, model, candidateBindingHash,
				launchConfigHash: manifest.codex.launchConfigHash, worktreeDir, edits,
				readablePaths: manifest.readablePaths, allowedPathPrefixes: planning.allowedPathPrefixes,
				admission: {
					runId, phase: 'implementation', profile: manifest.codex.profile, routeId: manifest.codex.routeId, mode: 'cli-segment',
					registrationHash, deadlineAtMs, inputHash, operationId, estimatedMicrousd: 1800,
				},
			});
			author = { ...native.author, roleId: 'implementer' };
			output = native.result.output;
			fence = native.fenced;
		} else {
			const response = await port.execute({
				schemaVersion: '1.0.0', runId, operationId, consumer: 'agent-sdlc', profile: apiRoute.profile,
				attribution: { phase: apiRoute.phase, taskId: task.taskId, nodeId: 'fixture', generation: 1, nodeAttempt: 1 },
				prompt: apiPrompt, structuredOutputSchema: apiProposalSchema,
				routingConstraints: { requiredCapabilities: ['structured-output'] }, requestedLimits: { maxCompletionTokens: 512 },
			});
			assert.equal(response.route.model, model);
			const settled = ledger.inspect(scopeId).attempts.at(-1);
			assert.equal(settled.request.operationId, operationId);
			assert.equal(settled.request.mode, 'api-call');
			assert.ok(settled.quiescenceHash);
			author = {
				scopeId, roleId: 'implementer', operationId, inputHash, attemptId: settled.attemptId,
				canonicalVendor: response.route.canonicalVendor, evidenceHash: settled.quiescenceHash,
			};
			({ proposal: output, fence } = await applyApiProposal({
				worktreeDir, manifest, output: response.output,
				lease: { leaseFile: path.join(fixture.runtimeDir, 'api-lease.sqlite'), attemptId: settled.attemptId },
			}));
		}
		accepted = verifyPilotFixtureCompletion({
			proposal: output, fence, attemptId: author.attemptId,
			task: {
				worktreeDir, runId, taskId: task.taskId, authoredPaths: [note], authoredTestPaths: [oracle],
				allowedPathPrefixes: planning.allowedPathPrefixes, acceptanceCriteria: [criterion], acceptanceEvidenceCommand: testArgv,
			},
			execCli: exec,
		});
		assert.equal(accepted.status, 'verified', JSON.stringify(accepted));
		const treeSha = measuredTree(fixture, worktreeDir, path.join(fixture.runtimeDir, 'candidate.index'));
		store.recordEvent(pilotContributionEvent(snapshot, anchor, { attempt: 1, parentTreeSha: baseTreeSha, treeSha, author, inputHash }));
		return { output: { action: { kind: 'complete', summary: output.summary } }, operationId: request.operationId, synthetic: true, usageRecordIds: [] };
	}
	fixture.governor.script.push(async request => {
		try {
			return await implement(request);
		} catch (error) {
			dispatchError = error;
			throw error;
		}
	}, { action: { kind: 'complete', summary: 'Updated the fixture note.' } },
	{ status: 'PASS', summary: 'Offline implementation review', findings: [] });
	const terminal = await runtime.authorize(approved, auth);
	if (dispatchError) throw dispatchError;
	assert.equal(terminal.state, 'READY_FOR_GIT_APPROVAL', JSON.stringify({
		error: terminal.lastError, blocked: terminal.blockedReason, accepted: accepted?.status,
		evidenceFailures: store.quality.listEvidenceCompletions(runId)
			.map(({ invocation }) => invocation.failureReason).filter(Boolean),
		implementerAttempts: fixture.governor.calls
			.filter(({ attribution }) => attribution?.roleId === 'implementer')
			.map(({ attribution }) => attribution.nodeAttempt),
	}));
	assert.ok(activationRejection);
	const reviews = store.listCriticReviews(runId).filter(review => review.phase === 'qa');
	assert.equal(reviews.length, 2);
	assert.ok(reviews.every(review => review.reviewerVendor === qa.vendor));
	assert.equal(store.quality.getBudget(runId).counters.physicalCalls, reviews.length);
	assert.deepEqual(store.quality.listClosures(runId).map(({ binding }) => binding.checkpointKind).sort(), ['final', 'slice']);
	assert.equal(gitCli('git', ['rev-parse', 'HEAD'], { cwd: rootDir, encoding: 'utf8' }).trim(), fixture.baseCommitSha);
	assert.equal(refs(), initialRefs);
	assert.equal(computeWorktreeDigest(terminal.worktreePath, [note, oracle]), accepted.candidateDigest);
	return collectArmEvidence({
		store, terminal, author, accepted, brief, requestedModel: model, routeId: manifest[arm].routeId,
		usageLedger: port.getRunUsageLedger(runId),
	});
}

try {
	const api = await setup('api');
	const codex = await setup('codex');
	assert.deepEqual(api.planning, codex.planning);
	const adapters = new Map([
		['openai-compatible-quality', { routeId: 'openai-compatible-quality', async execute({ prompt }) {
			const { brief, files } = JSON.parse(prompt);
			assert.equal(sha256(brief), api.planning.expectedBaseBriefHash);
			assert.deepEqual(files.map(({ path }) => path).sort(), edits.map(({ path }) => path).sort());
			const proposed = edits.map(({ path, before, after }) => {
				const file = files.find(entry => entry.path === path);
				assert.equal(file.content, before);
				return { path, expectedFileHash: file.hash, content: after };
			});
			return { status: 'succeeded', output: { summary: 'Updated the fixture note.', edits: proposed }, usage: fakeUsage };
		} }],
		[qa.routeId, { routeId: qa.routeId, async execute() {
			return { status: 'succeeded', output: { status: 'PASS', findings: [] }, usage: fakeUsage };
		} }],
	]);
	const governorOptions = { stateRoot, policyPath: path.join(api.fixture.rootDir, policyPath), localPolicyPath: null, adapters };
	const draft = {
		schemaVersion: '1.0.0', planning: api.planning, readablePaths: [note, oracle],
		policy: { path: policyPath, baseFileSha256: createHash('sha256').update(fs.readFileSync(bundledPolicy)).digest('hex'),
			effectivePolicyHash: pilotEffectivePolicyHash(governorOptions) },
		budget: { scopeId: 'activation-rehearsal', deadlineAtMs: Date.now() + 30_000, ceilingMicrousd: 100_000 },
		api: { runId: api.fixture.runId, routeId: 'openai-compatible-quality', profile: 'agent-sdlc-default', model, vendor: 'openai' },
		codex: { runId: codex.fixture.runId, routeId: 'codex', profile: 'agent-sdlc-default', model, vendor: 'openai',
			credentialMode: 'process-api-key', version, executableSha256: binaryHash, launchConfigHash: nativeFixtureLaunchHash(pins) },
		reviewRoutes: [qa],
	};
	const registration = pilotActivationRegistration(draft);
	const manifest = { ...draft, budget: { ...draft.budget, registrationHash: sha256(registration) } };
	const ledger = governor.ModelUsageLedger.forPilot({ stateRoot });
	assert.equal(ledger.register(registration), manifest.budget.registrationHash);
	const results = [
		await runArm('api', api, manifest, ledger, governorOptions),
		await runArm('codex', codex, manifest, ledger, governorOptions),
	];
	assert.equal(results[0].treeSha, results[1].treeSha);
	assert.equal(results[0].candidateDigest, results[1].candidateDigest);
	const { attempts, accounting } = ledger.inspect(manifest.budget.scopeId);
	assert.equal(accounting.heldMicrousd, 0n);
	assert.equal(accounting.reservedMicrousd, 0n);
	const phases = attempts.map(({ request }) => [request.runId === manifest.api.runId ? 'api' : 'codex', request.phase]);
	assert.deepEqual(phases, ['api', 'codex'].flatMap(arm => ['implementation', 'qa', 'qa'].map(phase => [arm, phase])));
	for (const attempt of attempts) {
		assert.match(attempt.quiescenceHash, /^[a-f0-9]{64}$/u);
		assert.equal(attempt.usage?.kind, 'complete');
		assert.ok(attempt.usage.estimatedMicrousd > 0);
		assert.ok(attempt.usage.estimatedMicrousd <= attempt.request.estimatedMicrousd);
	}
	const native = attempts.find(({ request }) => request.mode === 'cli-segment');
	assert.equal(native?.usage.estimatedMicrousd, (6 + edits.length * 2) * (120 + 20));
	assert.equal(accounting.estimatedMicrousd, attempts.reduce((sum, { usage }) => sum + BigInt(usage.estimatedMicrousd), 0n));
	console.log(JSON.stringify(buildRehearsalReceipt(manifest, results, attempts, accounting)));
} finally {
	for (const fixture of Object.values(armFixtures)) fixture.close();
	fs.rmSync(stateRoot, { recursive: true, force: true });
}
