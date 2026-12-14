import fs from 'node:fs';
import path from 'node:path';
import { readEvidenceFile } from '../host/evidence-files.ts';
import type { EvidenceCompletion } from '../host/evidence-types.ts';
import type { EvidenceObligation, QualityPolicy } from '../policy/contracts/quality-schema.ts';
import { excerptObligatedCases, fitCallback } from './obligation-case-excerpt.ts';
import { promptPacketText } from './qa-slice-scope.ts';

const CASE_SOURCE_READ_BYTES = 1_048_576;

export interface QualityEvidencePacketInput {
	worktreeDir: string;
	obligations: readonly EvidenceObligation[];
	receipts: readonly { receiptHash: string; completion: EvidenceCompletion | null }[];
	policy: QualityPolicy;
	checkpointKind?: string;
	omitSourcePaths?: readonly string[];
}

export interface QualityEvidencePacket {
	status: 'complete' | 'insufficient_evidence';
	reason: string | null;
	text: string;
	files: readonly { path: string; content: string }[];
	byteCount: number;
	lineCount: number;
}

export function checkpointReceiptRecords(receipts: QualityEvidencePacketInput['receipts']) {
	const receiptEvidence = receipts.map(({ receiptHash, completion }) => {
		if (
			!completion ||
			completion.receipt.status !== 'passed' ||
			completion.invocation.status !== 'completed' ||
			!completion.report
		) {
			return null;
		}
		return {
			receiptHash,
			dischargedObligationIds: completion.receipt.dischargedObligationIds,
			cases: completion.report.cases.map((result) => ({
				file: result.file,
				caseKey: result.caseKey,
				obligationIds: result.obligationIds,
				outcome: result.outcome,
				exercisedCapabilities: result.exercisedCapabilities,
				attempts: result.attempts.map(({ index, outcome, durationMs }) => ({
					index,
					outcome,
					durationMs,
				})),
			})),
		};
	});
	if (receiptEvidence.some((evidence) => evidence === null)) return null;
	return receiptEvidence.filter((item) => item !== null);
}

export function packQualityEvidencePacket({
	worktreeDir,
	obligations,
	receipts,
	policy,
	checkpointKind = 'slice',
	omitSourcePaths = [],
}: QualityEvidencePacketInput): QualityEvidencePacket {
	if (obligations.length === 0 || receipts.length === 0) {
		return Object.freeze({
			status: 'insufficient_evidence',
			reason: 'The checkpoint has no scoped obligations or execution receipts',
			text: '',
			files: Object.freeze([]),
			byteCount: 0,
			lineCount: 0,
		});
	}
	const normalizedReceipts = checkpointReceiptRecords(receipts);
	if (!normalizedReceipts) {
		return Object.freeze({
			status: 'insufficient_evidence',
			reason: 'A checkpoint receipt is missing, invalidated, or incomplete',
			text: '',
			files: Object.freeze([]),
			byteCount: 0,
			lineCount: 0,
		});
	}
	const omit = new Set(omitSourcePaths);
	for (const obligation of obligations) {
		const discharged = normalizedReceipts.some((receipt) =>
			receipt.dischargedObligationIds.includes(obligation.obligationId) &&
			obligation.testCases.every((testCase) =>
				receipt.cases.some((result) =>
					result.file === testCase.file &&
					result.caseKey === testCase.caseKey &&
					result.outcome === 'passed' &&
					result.obligationIds.includes(obligation.obligationId) &&
					obligation.requiredCapabilities.every((capability) =>
						result.exercisedCapabilities.includes(capability),
					),
				),
			),
		);
		if (!discharged) {
			return Object.freeze({
				status: 'insufficient_evidence',
				reason: `No current passing receipt discharges obligation ${obligation.obligationId}`,
				text: '',
				files: Object.freeze([]),
				byteCount: 0,
				lineCount: 0,
			});
		}
	}
	const caseIdsByPath = new Map<string, string[]>();
	for (const obligation of obligations) {
		for (const testCase of obligation.testCases) {
			const ids = caseIdsByPath.get(testCase.file) ?? [];
			if (obligation.caseId !== null && !ids.includes(obligation.caseId)) ids.push(obligation.caseId);
			caseIdsByPath.set(testCase.file, ids);
		}
	}
	const casePaths = [...caseIdsByPath.keys()].sort();
	const implementationPaths = [...new Set(obligations.flatMap((obligation) =>
		obligation.implementationPaths,
	))].sort();
	const reserved: Array<{ path: string; content: string }> = [];
	let sourceBytes = 0;
	let sourceLines = 0;
	for (const sourcePath of implementationPaths) {
		if (caseIdsByPath.has(sourcePath) || omit.has(sourcePath)) continue;
		const loaded = readReservedImplementation(
			worktreeDir, sourcePath, policy.retrieval.maxPacketBytes - sourceBytes,
		);
		if (!loaded.ok) return insufficient(loaded.reason);
		reserved.push({ path: sourcePath, content: loaded.content });
		sourceBytes += Buffer.byteLength(loaded.content, 'utf8');
		sourceLines += loaded.content.split('\n').length;
	}
	const packedCases: Array<{ path: string; content: string }> = [];
	for (const sourcePath of casePaths) {
		if (omit.has(sourcePath)) continue;
		const caseIds = caseIdsByPath.get(sourcePath) ?? [];
		const loaded = caseIds.length > 0
			? packCaseExcerpt({
				worktreeDir, sourcePath, caseIds, obligations, implementationPaths,
				receipts: normalizedReceipts, reserved, checkpointKind,
				priorPaths: packedCases.map((file) => file.path),
				priorContents: packedCases.map((file) => file.content),
				maxBytes: policy.retrieval.maxPacketBytes,
				maxLines: policy.retrieval.maxPacketLines,
			})
			: readContainedSource(worktreeDir, sourcePath, policy.retrieval.maxPacketBytes - sourceBytes);
		if (!loaded.ok) return insufficient(loaded.reason);
		packedCases.push({ path: sourcePath, content: loaded.content });
		sourceBytes += Buffer.byteLength(loaded.content, 'utf8');
		sourceLines += loaded.content.split('\n').length;
	}
	// Case excerpts stay ahead of reserved implementation files. sources keeps that order.
	const files = [...packedCases, ...reserved];
	const packet = buildEvidencePacket(files, obligations, implementationPaths, normalizedReceipts);
	const text = JSON.stringify(packet);
	const byteCount = Buffer.byteLength(promptPacketText(text, checkpointKind), 'utf8');
	const lineCount = sourceLines + text.split('\n').length;
	if (byteCount > policy.retrieval.maxPacketBytes || lineCount > policy.retrieval.maxPacketLines) {
		return insufficient('Case obligations and sources exceed the bounded initial evidence packet');
	}
	return Object.freeze({
		status: 'complete',
		reason: null,
		text,
		files: Object.freeze(files),
		byteCount,
		lineCount,
	});

	function insufficient(reason: string): QualityEvidencePacket {
		return Object.freeze({
			status: 'insufficient_evidence',
			reason,
			text: '',
			files: Object.freeze([]),
			byteCount: sourceBytes,
			lineCount: sourceLines,
		});
	}
}

type LoadedSource = { ok: true; content: string } | { ok: false; reason: string };

function implementationByteLength(worktreeDir: string, sourcePath: string): number | null {
	if (!sourcePath || sourcePath.includes('\\') || sourcePath.includes('\0') || path.isAbsolute(sourcePath)) return null;
	const segments = sourcePath.split('/');
	if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return null;
	let current = path.resolve(worktreeDir);
	for (const [index, segment] of segments.entries()) {
		current = path.join(current, segment);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(current);
		} catch {
			return null;
		}
		if (stat.isSymbolicLink()) return null;
		if (index === segments.length - 1) return stat.isFile() ? stat.size : null;
		if (!stat.isDirectory()) return null;
	}
	return null;
}

function readReservedImplementation(worktreeDir: string, sourcePath: string, maxBytes: number): LoadedSource {
	const size = implementationByteLength(worktreeDir, sourcePath);
	if (size !== null && size > maxBytes) {
		return { ok: false, reason: `Implementation source exceeds the packet: ${sourcePath} is ${size} bytes and ${maxBytes} bytes remain` };
	}
	try {
		const content = readEvidenceFile(path.resolve(worktreeDir), sourcePath, Math.max(size ?? maxBytes, 1)).toString('utf8');
		const raw = Buffer.byteLength(content, 'utf8');
		if (raw > maxBytes) {
			return { ok: false, reason: `Implementation source exceeds the packet: ${sourcePath} is ${raw} bytes and ${maxBytes} bytes remain` };
		}
		return { ok: true, content };
	} catch (error: unknown) {
		return { ok: false, reason: sourceFailure(error, sourcePath) };
	}
}

function readContainedSource(worktreeDir: string, sourcePath: string, maxBytes: number): LoadedSource {
	try {
		return { ok: true, content: readEvidenceFile(path.resolve(worktreeDir), sourcePath, maxBytes).toString('utf8') };
	} catch (error: unknown) {
		return { ok: false, reason: sourceFailure(error, sourcePath) };
	}
}

function buildEvidencePacket<TReceipt>(
	files: readonly { path: string; content: string }[],
	obligations: readonly EvidenceObligation[],
	implementationPaths: readonly string[],
	receipts: readonly TReceipt[],
) {
	return {
		sources: Object.fromEntries(files.map((file) => [file.path, file.content])),
		checkpointEvidence: obligations.map((obligation) => ({
			obligationId: obligation.obligationId,
			criterionId: obligation.criterionId,
			caseId: obligation.caseId,
			owner: obligation.owner,
			observableOutcome: obligation.observableOutcome,
			setupAction: obligation.setupAction,
			expectedResult: obligation.expectedResult,
			layer: obligation.layer,
			requiredCapabilities: obligation.requiredCapabilities,
			executedCases: obligation.testCases.map((testCase) => ({ ...testCase })),
		})),
		implementationPaths,
		receipts,
	};
}

export function compactedEvidenceBytes<TReceipt>(
	files: readonly { path: string; content: string }[],
	obligations: readonly EvidenceObligation[],
	implementationPaths: readonly string[],
	receipts: readonly TReceipt[],
	checkpointKind = 'slice',
): number {
	const text = JSON.stringify(buildEvidencePacket(files, obligations, implementationPaths, receipts));
	return Buffer.byteLength(promptPacketText(text, checkpointKind), 'utf8');
}

function packetWithinCeiling<TReceipt>(
	contents: readonly string[],
	paths: readonly string[],
	obligations: readonly EvidenceObligation[],
	implementationPaths: readonly string[],
	receipts: readonly TReceipt[],
	maxBytes: number,
	maxLines: number,
	checkpointKind: string,
): boolean {
	const sourceBytes = contents.reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0);
	if (sourceBytes > maxBytes) return false;
	const files = paths.map((filePath, index) => ({ path: filePath, content: contents[index] ?? '' }));
	const text = JSON.stringify(buildEvidencePacket(files, obligations, implementationPaths, receipts));
	const lineCount = contents.reduce((sum, content) => sum + content.split('\n').length, 0) + text.split('\n').length;
	return Buffer.byteLength(promptPacketText(text, checkpointKind), 'utf8') <= maxBytes && lineCount <= maxLines;
}

function remainderMiss<TReceipt>({
	reserved, caseId, sourcePath, priorPaths, priorContents, obligations, implementationPaths,
	receipts, maxBytes, checkpointKind,
}: {
	reserved: readonly { path: string; content: string }[];
	caseId: string;
	sourcePath: string;
	priorPaths: readonly string[];
	priorContents: readonly string[];
	obligations: readonly EvidenceObligation[];
	implementationPaths: readonly string[];
	receipts: readonly TReceipt[];
	maxBytes: number;
	checkpointKind: string;
}): string {
	if (reserved.length === 0) {
		return `Obligated assertions exceed the packet remainder: ${caseId} in ${sourcePath}`;
	}
	const files = [
		...priorPaths.map((filePath, index) => ({ path: filePath, content: priorContents[index] ?? '' })),
		...reserved,
	];
	const unused = maxBytes - compactedEvidenceBytes(
		files, obligations, implementationPaths, receipts, checkpointKind,
	);
	const listed = reserved.map((file) => `${file.path} ${Buffer.byteLength(file.content, 'utf8')} bytes`).join(', ');
	return `Reserved files leave ${unused} serialized bytes, short of the obligated assertions for ${caseId} in ${sourcePath}. Reserved files: ${listed}.`;
}

function packCaseExcerpt<TReceipt>({
	worktreeDir, sourcePath, caseIds, obligations, implementationPaths, receipts, reserved,
	priorPaths, priorContents, maxBytes, maxLines, checkpointKind,
}: {
	worktreeDir: string;
	sourcePath: string;
	caseIds: readonly string[];
	obligations: readonly EvidenceObligation[];
	implementationPaths: readonly string[];
	receipts: readonly TReceipt[];
	reserved: readonly { path: string; content: string }[];
	priorPaths: readonly string[];
	priorContents: readonly string[];
	maxBytes: number;
	maxLines: number;
	checkpointKind: string;
}): LoadedSource {
	let full: string;
	try {
		full = excerptCaseSource(worktreeDir, sourcePath, caseIds, CASE_SOURCE_READ_BYTES);
	} catch (error: unknown) {
		return { ok: false, reason: sourceFailure(error, sourcePath) };
	}
	const implContents = reserved.map((file) => file.content);
	const fits = (caseContent: string): boolean => packetWithinCeiling(
		[...priorContents, caseContent, ...implContents],
		[...priorPaths, sourcePath, ...reserved.map((file) => file.path)],
		obligations, implementationPaths, receipts, maxBytes, maxLines, checkpointKind,
	);
	const miss = (caseId: string) => remainderMiss({
		reserved, caseId, sourcePath, priorPaths, priorContents, obligations, implementationPaths,
		receipts, maxBytes, checkpointKind,
	});
	if (fits(full)) return { ok: true, content: full };
	const pieces: Array<{ caseId: string; text: string; minimum: string }> = [];
	for (const caseId of caseIds) {
		let text: string;
		try {
			text = excerptCaseSource(worktreeDir, sourcePath, [caseId], CASE_SOURCE_READ_BYTES);
		} catch (error: unknown) {
			return { ok: false, reason: sourceFailure(error, sourcePath) };
		}
		let minimum: string;
		try {
			minimum = fitCallback(text, caseId, Buffer.byteLength(requiredLines(text, caseId), 'utf8'));
		} catch (error: unknown) {
			return { ok: false, reason: sourceFailure(error, sourcePath) };
		}
		pieces.push({ caseId, text, minimum });
	}
	const rendered = pieces.map((piece) => piece.minimum);
	if (!fits(rendered.join('\n'))) {
		const accepted: string[] = [];
		for (const piece of pieces) {
			accepted.push(piece.minimum);
			if (!fits(accepted.join('\n'))) return { ok: false, reason: miss(piece.caseId) };
		}
		const caseId = pieces[0]?.caseId ?? caseIds[0] ?? sourcePath;
		return { ok: false, reason: miss(caseId) };
	}
	for (const [index, piece] of pieces.entries()) {
		let best = piece.minimum;
		let low = Buffer.byteLength(piece.minimum, 'utf8');
		let high = Buffer.byteLength(piece.text, 'utf8');
		while (low <= high) {
			const mid = Math.floor((low + high) / 2);
			let candidate: string;
			try {
				candidate = fitCallback(piece.text, piece.caseId, mid);
			} catch {
				low = mid + 1;
				continue;
			}
			rendered[index] = candidate;
			if (fits(rendered.join('\n'))) {
				best = candidate;
				low = mid + 1;
			} else {
				high = mid - 1;
			}
		}
		rendered[index] = best;
	}
	return { ok: true, content: rendered.join('\n') };
}

function requiredLines(text: string, caseId: string): string {
	const lines = text.split('\n').filter((line) => {
		return (line.includes('@case') && line.includes(caseId)) || line.includes('expect(') || line.includes('assert');
	});
	return lines.join('\n');
}

function sourceFailure(error: unknown, sourcePath: string): string {
	const message = error instanceof Error ? error.message : '';
	if (message.startsWith('Obligated case ') || message.startsWith('Obligated cases in ')) return message;
	return `Case source is unavailable: ${sourcePath}`;
}

function excerptCaseSource(
	worktreeDir: string,
	sourcePath: string,
	caseIds: readonly string[],
	maxBytes: number,
): string {
	if (maxBytes < 1) {
		throw new Error(`Obligated cases in ${sourcePath} exceed the bounded initial evidence packet`);
	}
	const source = readEvidenceFile(path.resolve(worktreeDir), sourcePath, CASE_SOURCE_READ_BYTES).toString('utf8');
	let excerpt: { text: string; missingCaseIds: readonly string[] };
	try {
		excerpt = excerptObligatedCases({ filePath: sourcePath, source, caseIds, maxBytes });
	} catch {
		throw new Error(`Obligated cases in ${sourcePath} exceed the bounded initial evidence packet`);
	}
	if (excerpt.missingCaseIds.length > 0 || excerpt.text.length === 0) {
		const missing = excerpt.missingCaseIds.length > 0 ? excerpt.missingCaseIds : caseIds;
		throw new Error(missing.map((caseId) => `Obligated case ${caseId} has no excerpt in ${sourcePath}`).join('; '));
	}
	return excerpt.text;
}
