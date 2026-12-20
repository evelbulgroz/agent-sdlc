import crypto from 'node:crypto';
import { estimatePromptTokens as estimatePromptTokensDefault } from '@evelbulgroz/model-usage-govenor/tokenizer';
import type { ModelOperationInput } from '../persistence/model-operation-records.ts';
import { SdlcError } from '../policy/errors.ts';
import {
	type MinimalToolCallRecord,
	promptBlocks as renderPromptBlocks,
} from './minimal-prompt.ts';
import {
	type CompletionValidatorFn,
	WRITE_TOOLS,
	buildAuditRequiredFeedback,
	checkMissingAuthoredFiles,
	checkRemainingRemovedPaths,
	computeWorktreeDigest,
	unchangedSkippedTestSentence,
	evaluateEvidence,
} from './minimal-verification.ts';
import { confirmVerification } from './verification-retry.ts';
import type { CommandExecFn } from './tool-commands.ts';
import { timedExec, timedSpan } from '../persistence/run-spans.ts';
import { executeTool, minimalActionSchema } from './tools.ts';
import { withLastSummary } from './last-summary.ts';
import { repairFeedback, terminalEvidenceFailure } from './evidence-failure-message.ts';
import {
	capResidue,
	checkpointFailure,
	feedbackAfterWrite,
	presenceStay,
	type CheckpointFailure,
	type PresenceTrack,
} from './minimal-executor-helpers.ts';
export { minimalActionSchema };
export const MINIMAL_TOOL_CALL_CAP = 150;
export const MINIMAL_ATTEMPT_WALL_MS = 60 * 60 * 1000;
export const MINIMAL_MAX_ATTEMPTS = 3;
import type {
	ArtifactStoreLike,
	AttemptOutcome,
	AuditState,
	EstimatePromptTokensFn,
	GovernorActionOutput,
	GovernorExecuteResult,
	GovernorLike,
	LoadedImplementerRole,
	MinimalExecuteResult,
	MinimalExecutorInput,
	MinimalExecutorOptions,
	MinimalRuntimeStoreLike,
	RoleRegistryLike,
} from './minimal-executor-types.ts';
export type {
	LoadedImplementerRole,
	RoleRegistryLike,
	ArtifactStoreLike,
	MinimalRuntimeStoreLike,
	GovernorActionOutput,
	GovernorExecuteResult,
	GovernorLike,
	MinimalExecutorInput,
	MinimalExecuteResult,
	AttemptOutcome,
	MinimalExecutorOptions,
} from './minimal-executor-types.ts';

function presenceSentence(input: MinimalExecutorInput): string | null {
	const missing =
		input.auditGate === true
			? checkMissingAuthoredFiles(input.worktreeDir, input.authoredPaths, input.authoredTestPaths)
			: null;
	return missing
		?? checkRemainingRemovedPaths(input.worktreeDir, input.removedPaths)
		?? unchangedSkippedTestSentence(input.worktreeDir, input.skippedTestPaths, input.readParentFile);
}

/**
 * Governed working-set implementer loop with post-hoc validation and optional
 * two-call AUDIT_REQUIRED completion gate. Model operations route exclusively
 * through the injected governor.
 */
export class MinimalExecutor {
	readonly governor: GovernorLike;
	readonly artifactStore: ArtifactStoreLike;
	readonly roleRegistry: RoleRegistryLike;
	readonly runtimeStore: MinimalRuntimeStoreLike | null;
	readonly execCli: CommandExecFn;
	readonly clock: () => number;
	readonly estimatePromptTokens: EstimatePromptTokensFn;
	readonly completionValidator: CompletionValidatorFn | null;

	constructor({
		governor,
		artifactStore,
		roleRegistry,
		runtimeStore = null,
		execCli,
		clock = () => Date.now(),
		estimatePromptTokens = estimatePromptTokensDefault,
		completionValidator = null,
	}: MinimalExecutorOptions) {
		this.governor = governor;
		this.artifactStore = artifactStore;
		this.roleRegistry = roleRegistry;
		this.runtimeStore = runtimeStore;
		this.execCli = timedExec(runtimeStore, execCli);
		this.clock = clock;
		this.estimatePromptTokens = estimatePromptTokens;
		this.completionValidator = completionValidator;
	}

	async execute(input: MinimalExecutorInput): Promise<MinimalExecuteResult> {
		if (!Array.isArray(input.verificationCommands) || input.verificationCommands.length === 0) {
			await this.writeTranscript(input, {
				attempt: 1,
				prompt: '',
				toolCalls: [],
				failureReason: 'verification-missing',
				passed: false,
				started: this.clock(),
			});
			return { status: 'failed', failureReason: 'verification-missing', attempts: 1 };
		}
		let feedback = '';
		const toolCalls: MinimalToolCallRecord[] = [];
		const auditState: AuditState = { auditedDigest: null, challenged: false };
		const maxAttempts = input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS;
		if (!Number.isInteger(maxAttempts) || maxAttempts < 1 ||
			(input.maxSourceEditIterations !== undefined && maxAttempts > 2)) {
			throw new SdlcError('INVALID_INPUT', 'Source edit iterations must be 1 or 2');
		}
		for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
			const outcome = await this.runAttempt(input, attempt, feedback, toolCalls, auditState);
			if (outcome.done) return outcome.result;
			feedback = outcome.feedback;
		}
		return { status: 'failed', failureReason: 'verification-failed', attempts: maxAttempts };
	}

	async runAttempt(
		input: MinimalExecutorInput,
		attempt: number,
		initialFeedback: string,
		toolCalls: MinimalToolCallRecord[] = [],
		auditState: AuditState = { auditedDigest: null, challenged: false },
	): Promise<AttemptOutcome> {
		const started = this.clock();
		const attemptStart = toolCalls.length;
		const schema = input.pilotFixtureTools?.schema ?? minimalActionSchema();
		let feedback = initialFeedback;
		let attemptToolCalls = 0;
		const presenceTrack: PresenceTrack = { remembered: null, continued: false };
		while (true) {
			if (this.clock() - started >= MINIMAL_ATTEMPT_WALL_MS) {
				const prompt = this.buildPrompt(input, feedback, toolCalls);
				await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'wall-time', passed: false, started });
				return { done: true, result: { status: 'failed', failureReason: 'wall-time', attempts: attempt } };
			}
			const blocks = this.promptBlocks(input, feedback, toolCalls);
			const prompt = blocks.join('\n');
			const loaded = this.roleRegistry.loadRole('implementer');
			const estimate = this.estimatePromptTokens({ prompt, structuredOutputSchema: schema });
			if (estimate.promptTokens > loaded.role.requestedLimits.maxPromptTokens) {
				await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'maxPromptTokens', passed: false, started });
				return { done: true, result: { status: 'failed', failureReason: 'maxPromptTokens', attempts: attempt } };
			}
			const request = this.buildRequest(input, loaded, prompt, blocks, schema, attempt, toolCalls.length, feedback);
			let result: GovernorExecuteResult;
			try {
				if (typeof this.governor?.assertCanReserve === 'function') {
					await this.governor.assertCanReserve(request);
				}
				result = await timedSpan(this.runtimeStore, 'implementer', `${input.taskId} attempt ${attempt} step ${toolCalls.length}`, () => this.governor.execute(request));
			} catch (error) {
				const errCode =
					error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
						? error.code
						: 'governor';
				await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: errCode, passed: false, started });
				this.recordOperation(request, 'failed', error, null);
				return { done: true, result: { status: 'failed', failureReason: errCode, attempts: attempt } };
			}
			this.recordOperation(request, 'succeeded', null, result);
			const outObj =
				result?.output && typeof result.output === 'object'
					? (result.output as { action?: unknown })
					: null;
			const action = (outObj?.action ?? null) as GovernorActionOutput | null;
			if (action?.kind === 'complete') {
				const finished = await this.finishAttempt(input, {
					attempt, prompt, toolCalls, started, feedback, auditState, attemptStart, presenceTrack,
				});
				if (!finished.done && finished.auditRequired) {
					feedback = finished.feedback;
					continue;
				}
				return withLastSummary(finished, action.summary);
			}
			if (action?.kind === 'tool_call') {
				const toolName = action.toolName ?? '';
				const dispatched = await this.dispatchTool({ toolName, parameters: action.parameters }, input);
				if (dispatched.terminal) {
					await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: dispatched.reason, passed: false, started });
					return { done: true, result: { status: 'failed', failureReason: dispatched.reason, attempts: attempt } };
				}
				if (WRITE_TOOLS.has(toolName) && !dispatched.result?.error && !dispatched.result?.code) {
					auditState.auditedDigest = null;
					feedback = feedbackAfterWrite(feedback);
					if (presenceSentence(input) !== presenceTrack.remembered) presenceTrack.remembered = null;
				}
				toolCalls.push({ toolName, parameters: action.parameters ?? {}, result: dispatched.result ?? null });
				attemptToolCalls += 1;
				if (attemptToolCalls >= MINIMAL_TOOL_CALL_CAP) {
					await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'tool-calls', passed: false, started });
					if (attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) {
						return { done: true, result: { status: 'failed', failureReason: 'tool-calls', attempts: attempt } };
					}
					const residue = capResidue(toolCalls, feedback, MINIMAL_TOOL_CALL_CAP);
					toolCalls.length = 0;
					auditState.auditedDigest = null;
					return { done: false, feedback: residue };
				}
				continue;
			}
			await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'model-output', passed: false, started });
			return { done: true, result: { status: 'failed', failureReason: 'model-output', attempts: attempt } };
		}
	}

	async finishAttempt(
		input: MinimalExecutorInput,
		{
			attempt,
			prompt,
			toolCalls,
			started,
			auditState,
			attemptStart,
			presenceTrack,
		}: {
			attempt: number;
			prompt: string;
			toolCalls: MinimalToolCallRecord[];
			started: number;
			feedback?: string;
			auditState?: AuditState | null;
			attemptStart: number;
			presenceTrack: PresenceTrack;
		},
	): Promise<AttemptOutcome> {
		const scopePaths = input.authoredPaths ?? input.allowedWritePathPrefixes ?? [];
		if (input.auditGate === true && auditState?.auditedDigest) {
			const currentDigest = computeWorktreeDigest(input.worktreeDir, scopePaths);
			if (currentDigest === auditState.auditedDigest) {
				await this.writeTranscript(input, { attempt, prompt, toolCalls: [...toolCalls], failureReason: null, passed: true, started });
				return { done: true, result: { status: 'completed', failureReason: null, attempts: attempt } };
			}
		}
		const presence = presenceSentence(input);
		const decision = presenceStay(presence, presenceTrack.remembered);
		presenceTrack.remembered = decision.remembered;
		if (presence && decision.stay) {
			presenceTrack.continued = true;
			if (auditState) auditState.auditedDigest = null;
			return { done: false, auditRequired: true, feedback: presence };
		}
		if (presence) {
			if (auditState) auditState.auditedDigest = null;
			await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'evidence-failed', passed: false, started });
			if (attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) return terminalEvidenceFailure(attempt, presence);
			return { done: false, feedback: presence };
		}
		const staticMiss = this.completionValidator?.staticCheck?.() ?? null;
		if (staticMiss) {
			if (auditState) auditState.auditedDigest = null;
			await this.writeTranscript(input, { attempt, prompt, toolCalls, failureReason: 'evidence-failed', passed: false, started });
			if (attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) return terminalEvidenceFailure(attempt, staticMiss);
			return { done: false, feedback: staticMiss };
		}
		const verification = confirmVerification({
			execCli: this.execCli,
			runtimeStore: this.runtimeStore,
			clock: this.clock,
			input,
			attempt,
			toolCalls,
			attemptStart,
		});
		const recorded: MinimalToolCallRecord[] = [...toolCalls];
		if (verification.output) {
			const command = input.verificationCommands[0] ?? [];
			recorded.push({
				toolName: 'run_allowlisted_command',
				parameters: { command: command[0], args: command.slice(1) },
				result: { exitCode: verification.exitCode ?? 1, stdout: verification.output, stderr: '' },
			});
		}
		if (!verification.ok) {
			if (auditState) auditState.auditedDigest = null;
			const reason = verification.reason;
			await this.writeTranscript(input, { attempt, prompt, toolCalls: recorded, failureReason: reason, passed: false, started });
			if (verification.terminal || attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) {
				return { done: true, result: { status: 'failed', failureReason: reason, attempts: attempt } };
			}
			return { done: false, feedback: verification.output };
		}
		const evidence = evaluateEvidence(input, toolCalls, verification, this.completionValidator);
		if (evidence && evidence.pass === false) {
			if (auditState) auditState.auditedDigest = null;
			const feedback = repairFeedback(evidence.summary, verification.output);
			await this.writeTranscript(input, { attempt, prompt, toolCalls: recorded, failureReason: 'evidence-failed', passed: false, started });
			if (attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) return terminalEvidenceFailure(attempt, feedback);
			return { done: false, feedback };
		}
		if (input.verifyCheckpointEvidence) {
			try {
				await input.verifyCheckpointEvidence();
			} catch (error) {
				if (error instanceof SdlcError && error.code !== 'TASK_EXECUTION_FAILED') throw error;
				if (auditState) auditState.auditedDigest = null;
				const details = checkpointFailure(error);
				const feedback = error instanceof Error ? error.message : String(error);
				await this.writeTranscript(input, { attempt, prompt, toolCalls: recorded, failureReason: 'evidence-failed', passed: false, started, checkpointFailure: details });
				if (attempt >= (input.maxSourceEditIterations ?? MINIMAL_MAX_ATTEMPTS)) {
					return terminalEvidenceFailure(attempt, feedback, details ? { checkpointFailure: details } : {});
				}
				return { done: false, feedback };
			}
		}
		if (input.auditGate === true && auditState && !auditState.challenged && !presenceTrack.continued) {
			const candidateDigest = computeWorktreeDigest(input.worktreeDir, scopePaths);
			auditState.auditedDigest = candidateDigest;
			auditState.challenged = true;
			return { done: false, auditRequired: true, feedback: buildAuditRequiredFeedback(candidateDigest) };
		}
		await this.writeTranscript(input, { attempt, prompt, toolCalls: recorded, failureReason: null, passed: true, started });
		return { done: true, result: { status: 'completed', failureReason: null, attempts: attempt } };
	}

	promptBlocks(input: MinimalExecutorInput, feedback: string, toolCalls: readonly MinimalToolCallRecord[]): string[] {
		return renderPromptBlocks(input, feedback, toolCalls);
	}

	buildPrompt(input: MinimalExecutorInput, feedback: string, toolCalls: readonly MinimalToolCallRecord[]): string {
		return this.promptBlocks(input, feedback, toolCalls).join('\n');
	}

	buildRequest(
		input: MinimalExecutorInput,
		loaded: LoadedImplementerRole,
		prompt: string,
		blocks: readonly string[],
		schema: Record<string, unknown>,
		attempt: number,
		step: number,
		feedback: string,
	) {
		const role = loaded.role;
		const cacheTail = Boolean(feedback) && blocks.length > 1;
		const preferredRouteIds = (process.env.AGENT_SDLC_PREFERRED_ROUTES ?? '').split(',').map((routeId) => routeId.trim()).filter(Boolean);
		const failoverCap = Number.parseInt(process.env.AGENT_SDLC_MAX_ROUTE_FAILOVERS ?? '', 10);
		const requestedLimits =
			Number.isSafeInteger(failoverCap) && failoverCap >= 0
				? { ...role.requestedLimits, maxFailovers: Math.min(role.requestedLimits.maxFailovers ?? failoverCap, failoverCap) }
				: role.requestedLimits;
		return {
			schemaVersion: '1.0.0',
			operationId: `minimal:${input.taskId}:${attempt}:${step}:${crypto.randomUUID()}`,
			runId: input.runId,
			consumer: 'agent-sdlc',
			profile: role.modelProfile,
			attribution: {
				taskId: input.taskId,
				nodeId: 'minimal-executor',
				roleId: 'implementer',
				generation: 0,
				nodeAttempt: attempt,
				phase: 'implementation',
			},
			prompt,
			...(blocks.length > 1 ? { promptBlocks: blocks } : {}),
			...(cacheTail ? { promptCacheBreakpoint: blocks.length - 2 } : {}),
			structuredOutputSchema: schema,
			routingConstraints: {
				requiredCapabilities: ['structured-output'],
				strategy: role.routingStrategy ?? 'balanced',
				...(role.minQualityTier != null ? { minQualityTier: role.minQualityTier } : {}),
				...(preferredRouteIds.length > 0 ? { preferredRouteIds } : {}),
			},
			requestedLimits,
		};
	}

	async dispatchTool(
		action: { toolName: string; parameters?: Record<string, unknown> },
		input: MinimalExecutorInput,
	): Promise<{ terminal: true; reason: string; result?: undefined } | { terminal?: false; result: Record<string, unknown> | null }> {
		try {
			const fixture = input.pilotFixtureTools;
			if (fixture) {
				if (fixture.worktreeDir !== input.worktreeDir) throw new SdlcError('INVALID_INPUT', 'Fixture worktree mismatch');
				return { result: await fixture.call(action.toolName, action.parameters) };
			}
			const result = executeTool({
				toolName: action.toolName,
				parameters: action.parameters ?? {},
				worktreeDir: input.worktreeDir,
				allowedPathPrefixes: input.allowedWritePathPrefixes ?? [],
				allowedPackages: input.allowedPackages ?? [],
				pageOverflow: true,
				execCli: this.execCli,
				prepareCommand: input.prepareExploratory,
			});
			return { result };
		} catch (error) {
			const errObj = error as { message?: string; code?: string; metadata?: { candidatePath?: unknown; candidates?: unknown } };
			if (String(errObj?.message ?? '').startsWith('page-write-failed')) {
				return { terminal: true, reason: 'page-write-failed' };
			}
			const metadata = errObj?.metadata ?? {};
			return {
				result: {
					error: errObj?.message ?? String(error),
					code: errObj?.code ?? 'INVALID_INPUT',
					...(typeof metadata.candidatePath === 'string' ? { candidatePath: metadata.candidatePath } : {}),
					...(Array.isArray(metadata.candidates) ? { candidates: metadata.candidates } : {}),
				},
			};
		}
	}

	recordOperation(
		request: { operationId: string; runId: string; attribution: { taskId: string } },
		status: 'succeeded' | 'failed',
		error: unknown,
		result: GovernorExecuteResult | null,
	): void {
		const record = this.runtimeStore?.recordModelOperation;
		if (typeof record !== 'function') return;
		let outputArtifact: string | null = null;
		if (status === 'succeeded') {
			if (typeof this.artifactStore?.writeJson !== 'function') {
				throw new SdlcError('INVALID_INPUT', 'Minimal executor requires an artifact store');
			}
			outputArtifact = this.artifactStore.writeJson('model-proposal', {
				kind: 'model-proposal',
				operationId: request.operationId,
				output: result?.output ?? null,
			});
		}
		const errCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : null;
		record.call(this.runtimeStore, {
			operationId: request.operationId,
			runId: request.runId,
			synthetic: this.governor?.synthetic === true,
			status,
			outputArtifact,
			errorCode: errCode,
			taskId: request.attribution.taskId,
			roleId: 'implementer',
			routeId: result?.route?.routeId ?? null,
			provider: result?.route?.provider ?? null,
			modelId: result?.route?.model ?? null,
			usageRecordIds: result?.usageRecordIds ?? [],
		});
	}

	async writeTranscript(
		input: MinimalExecutorInput,
		{ attempt, prompt, toolCalls, failureReason, passed, started, checkpointFailure }: {
			attempt: number;
			prompt: string;
			toolCalls: readonly MinimalToolCallRecord[];
			failureReason: string | null;
			passed: boolean;
			started: number;
			checkpointFailure?: CheckpointFailure;
		},
	): Promise<void> {
		if (typeof this.artifactStore?.writeJson !== 'function') {
			throw new SdlcError('INVALID_INPUT', 'Minimal executor requires an artifact store');
		}
		await this.artifactStore.writeJson('minimal-executor-attempt', {
			kind: 'minimal-executor-attempt',
			taskId: input.taskId,
			attempt,
			prompt,
			toolCalls,
			failureReason: failureReason ?? null,
			...(checkpointFailure ? { checkpointFailure } : {}),
			passed: passed === true,
			wallMs: this.clock() - started,
		});
	}
}
