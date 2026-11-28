import { SdlcError } from '../policy/errors.ts';
import { measureSpecPrompt } from '../review/critic-prompt.ts';
import type { SpecDocumentPackingInput } from '../review/critic-input-packing.ts';

export function assertSpecPromptFits(
	draft: SpecDocumentPackingInput, rootDir: string, obligationsHash?: string,
): void {
	const packing = measureSpecPrompt(draft, rootDir, obligationsHash);
	if (!packing.fits) throw new SdlcError('INPUT_OVERSIZED',
		`Specification critic prompt has ${packing.byteCount} bytes, ${packing.lineCount} lines; exceeds packing ceiling (${packing.maxBytes} bytes / ${packing.maxLines} lines)`,
		packing);
}

export function specPromptStartRefusal(checked: Record<string, unknown>): Record<string, unknown> {
	const completeness = checked.completeness as
		{ missingFields?: readonly string[]; ambiguousFields?: readonly string[] } | undefined;
	const packing = checked.specPromptPacking;
	const oversized = packing !== null && typeof packing === 'object' && 'fits' in packing && packing.fits === false;
	return {
		ready: false,
		missingFields: [...(completeness?.missingFields ?? []), ...(completeness?.ambiguousFields ?? [])],
		completeness: checked.completeness ?? null,
		acceptanceCriteriaQuality: checked.acceptanceCriteriaQuality ?? null,
		...(checked.productObligations ? { productObligations: checked.productObligations } : {}),
		...(packing ? { specPromptPacking: packing } : {}),
		continuation: oversized
			? { action: 'stop', reason: 'SPEC_PROMPT_OVERSIZED' }
			: { action: 'answer', reason: 'SPEC_INCOMPLETE' },
	};
}
