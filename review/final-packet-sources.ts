import type { EvidenceObligation } from '../policy/contracts/quality-schema.ts';
import { sha256 } from '../policy/contracts/primitives.ts';
import { promptPacketText } from './qa-slice-scope.ts';
import type { QualityEvidencePacket } from './quality-evidence-packing.ts';

export interface SlicePacketView {
	checkpointId: string;
	packetHash: string;
	sourcePaths: readonly string[];
	compactedText: string;
}

export interface RevisionRef {
	taskId: string;
	executionRevision: number;
	patchHash: string;
}

interface CoverageClosure {
	status: string;
	binding: { checkpointId: string; checkpointKind: string };
	selectedRevisions: readonly RevisionRef[];
}

export function slicePacketRecord(checkpointId: string, packetText: string) {
	const compactedText = promptPacketText(packetText, 'slice');
	const parsed = JSON.parse(packetText) as { sources?: Record<string, unknown> };
	return {
		checkpointId,
		packetHash: sha256(compactedText),
		sourcePaths: Object.keys(parsed.sources ?? {}).sort(),
		compactedText,
	};
}

export function evidenceSourcePaths(obligations: readonly EvidenceObligation[]): Set<string> {
	const paths = new Set<string>();
	for (const obligation of obligations) {
		for (const file of obligation.implementationPaths) paths.add(file);
		for (const testCase of obligation.testCases) paths.add(testCase.file);
	}
	return paths;
}

const CRITERION_ID = /^AC-\d{2,}$/;

function citedCriterionIds(compactedText: string): string[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(compactedText);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
	const evidence = (parsed as { checkpointEvidence?: unknown }).checkpointEvidence;
	if (!Array.isArray(evidence)) return [];
	const ids = new Set<string>();
	for (const entry of evidence) {
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		const criterionId = (entry as { criterionId?: unknown }).criterionId;
		if (typeof criterionId === 'string' && CRITERION_ID.test(criterionId)) ids.add(criterionId);
	}
	return [...ids].sort();
}

function revisionMatches(selected: RevisionRef, currentRevisions: readonly RevisionRef[]): boolean {
	return currentRevisions.some((current) =>
		current.taskId === selected.taskId &&
		current.executionRevision === selected.executionRevision &&
		current.patchHash === selected.patchHash);
}

export function matchingSlicePackets(
	records: readonly SlicePacketView[],
	closures: readonly CoverageClosure[],
	currentRevisions: readonly RevisionRef[],
	relevantPaths: ReadonlySet<string>,
): SlicePacketView[] {
	const covered = records.filter((record) => {
		if (record.compactedText.length === 0 || sha256(record.compactedText) !== record.packetHash) return false;
		if (citedCriterionIds(record.compactedText).length === 0) return false;
		if (!record.sourcePaths.some((file) => relevantPaths.has(file))) return false;
		return closures.some((closure) =>
			closure.status === 'accepted' &&
			closure.binding.checkpointKind === 'slice' &&
			closure.binding.checkpointId === record.checkpointId &&
			closure.selectedRevisions.every((selected) => revisionMatches(selected, currentRevisions)));
	});
	return [...covered].sort((left, right) => left.checkpointId < right.checkpointId ? -1 : left.checkpointId > right.checkpointId ? 1 : 0);
}

export function qaCriticTestOutput({
	compactedText,
	checkpointKind,
	reused = [],
	followUpResponseJson,
}: {
	compactedText: string;
	checkpointKind: string;
	reused?: readonly Pick<SlicePacketView, 'checkpointId' | 'packetHash' | 'compactedText'>[];
	followUpResponseJson?: string;
}): string {
	let body = compactedText;
	if (checkpointKind === 'final') {
		const lines = [...reused]
			.sort((left, right) => left.checkpointId < right.checkpointId ? -1 : left.checkpointId > right.checkpointId ? 1 : 0)
			.flatMap((record) => {
				const ids = citedCriterionIds(record.compactedText);
				return ids.length === 0 ? [] : [`${record.checkpointId} ${record.packetHash} ${ids.join(' ')}`];
			});
		if (lines.length > 0) body = `${compactedText}\nAccepted slice evidence:\n${lines.join('\n')}`;
	}
	if (followUpResponseJson !== undefined) return `${body}\nFollow-up retrieval: ${followUpResponseJson}`;
	return body;
}

export function attachFinalFields(
	packet: QualityEvidencePacket,
	records: readonly Pick<SlicePacketView, 'checkpointId' | 'packetHash' | 'sourcePaths'>[],
	integrationTreeSha: string,
	selectedRevisions: readonly RevisionRef[],
	maxBytes: number,
	maxLines: number,
): QualityEvidencePacket {
	if (packet.status !== 'complete') return packet;
	const parsed = JSON.parse(packet.text) as Record<string, unknown>;
	parsed.slicePackets = [...records].map((record) => ({
		checkpointId: record.checkpointId,
		packetHash: record.packetHash,
		sourcePaths: [...record.sourcePaths].sort(),
	})).sort((left, right) => left.checkpointId < right.checkpointId ? -1 : left.checkpointId > right.checkpointId ? 1 : 0);
	parsed.integrationTreeSha = integrationTreeSha;
	parsed.selectedRevisions = (selectedRevisions ?? []).map((revision) => ({
		taskId: revision.taskId,
		executionRevision: revision.executionRevision,
		patchHash: revision.patchHash,
	}));
	const text = JSON.stringify(parsed);
	const byteCount = Buffer.byteLength(promptPacketText(text, 'final'), 'utf8');
	const lineCount = packet.lineCount - packet.text.split('\n').length + text.split('\n').length;
	if (byteCount > maxBytes || lineCount > maxLines) {
		return Object.freeze({
			status: 'insufficient_evidence',
			reason: 'Case obligations and sources exceed the bounded initial evidence packet',
			text: '',
			files: Object.freeze([]),
			byteCount: 0,
			lineCount: 0,
		});
	}
	return Object.freeze({ ...packet, text, byteCount, lineCount });
}
