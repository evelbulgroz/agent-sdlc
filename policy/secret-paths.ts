import path from 'node:path';

function matchesSecretPattern(normalized: string, pattern: string): boolean {
	const clean = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
	if (!clean) return false;
	if (clean.startsWith('*')) return normalized.endsWith(clean.slice(1));
	return normalized === clean || normalized.startsWith(`${clean}/`);
}

export function isSecretOrExcludedPath(relPath: unknown, secretPaths: readonly string[] = []): boolean {
	if (typeof relPath !== 'string') return true;
	const normalized = relPath.split(path.sep).join('/').replace(/^\.\//, '');
	if (
		secretPaths.some((pattern) => matchesSecretPattern(normalized, pattern)) ||
		normalized === '.env' ||
		normalized.startsWith('.env') ||
		normalized.includes('/.env')
	) {
		return true;
	}
	if (
		normalized.endsWith('.key') ||
		normalized.endsWith('.pem') ||
		normalized.endsWith('.cert') ||
		normalized.endsWith('.crt')
	) {
		return true;
	}
	return /(?:^|\/)(?:dist|build|\.cache|coverage|node_modules)(?:\/|$)/.test(normalized);
}
