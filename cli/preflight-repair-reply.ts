import { HOST_PREFLIGHT_REPAIR_CHOICES } from '../policy/contracts/host-invocation-schema.ts';
import { SdlcError } from '../policy/errors.ts';

export function preflightRepairResponse(input: unknown): { action: string; bindingHash: string } {
	if (!input || typeof input !== 'object' || Array.isArray(input)) {
		throw new SdlcError('INVALID_INPUT', 'Preflight repair response must be an object');
	}
	const record = input as Record<string, unknown>;
	const keys = Object.keys(record).sort().join(',');
	if ((keys !== 'action,bindingHash' && keys !== 'action,bindingHash,interruptId,schemaVersion') ||
		typeof record.bindingHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.bindingHash) ||
		typeof record.action !== 'string' || !(HOST_PREFLIGHT_REPAIR_CHOICES as readonly string[]).includes(record.action) ||
		(keys !== 'action,bindingHash' && (record.schemaVersion !== '1.0.0' ||
			record.interruptId !== `preflight-${record.bindingHash.slice(0, 40)}`))) {
		throw new SdlcError('INVALID_INPUT', 'Preflight repair response is malformed');
	}
	return { action: record.action, bindingHash: record.bindingHash };
}

export function mergePreflightRepairReply(
	card: { responseSlots?: unknown; responseDocument?: unknown } | null | undefined,
	payload: Record<string, unknown>,
	filled: Record<string, unknown>,
): Record<string, unknown> | null {
	const slots = card?.responseSlots;
	const choices = slots && typeof slots === 'object' && !Array.isArray(slots)
		? (slots as { choices?: unknown }).choices : null;
	if (JSON.stringify(choices) !== JSON.stringify(HOST_PREFLIGHT_REPAIR_CHOICES)) return null;
	const response = preflightRepairResponse(payload);
	if (response.bindingHash !== filled.bindingHash || response.action !== filled.action) {
		throw new SdlcError('INVALID_INPUT', 'Preflight repair response binding is stale');
	}
	return filled;
}
