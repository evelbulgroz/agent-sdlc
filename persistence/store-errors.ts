import { SdlcError, asSdlcError } from '../policy/errors.ts';

function messageOf(error: unknown): string {
	return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
		? error.message : '';
}

export function isStoreBusy(error: unknown): boolean {
	return /\b(?:locked|busy)\b/i.test(messageOf(error));
}

export function storeOpenError(error: unknown): SdlcError {
	if (isStoreBusy(error)) {
		return new SdlcError('STORE_BUSY', 'Runtime database is busy', {}, { cause: error });
	}
	if (/malformed|not a database|disk image/i.test(messageOf(error))) {
		return new SdlcError('STORE_CORRUPT', 'Runtime database is corrupt', {}, { cause: error });
	}
	return asSdlcError(error, 'INTERNAL_ERROR', 'Runtime database initialization failed');
}
