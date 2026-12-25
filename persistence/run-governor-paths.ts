import fs from 'node:fs';
import path from 'node:path';
import { loadPolicy } from '@evelbulgroz/model-usage-govenor/policy';
import { validateRunId } from '../policy/contracts/primitives.ts';
import { SdlcError } from '../policy/errors.ts';

export function governorLedgerPaths(rootDir: string, runId: string, kind: 'runs' | 'archive'): string[] {
	validateRunId(runId);
	const roots = new Set([
		loadPolicy.resolveDefaultStateRoot(rootDir),
		loadPolicy.resolveDefaultStateRoot(),
		path.join(rootDir, 'tools/.model-usage'),
	].map(root => path.resolve(root)));
	return [...roots].map(root => path.join(root, kind, `${runId}.json`));
}

export function resolveGovernorLedger(rootDir: string, runId: string, allowArchive = true): string | null {
	for (const kind of (allowArchive ? ['runs', 'archive'] : ['runs']) as ('runs' | 'archive')[]) {
		const existing = governorLedgerPaths(rootDir, runId, kind).filter(file => {
			try {
				const info = fs.lstatSync(file);
				if (!info.isFile() || fs.realpathSync(file) !== path.resolve(file)) throw new Error('Uncontained governor ledger');
				return true;
			} catch (error) {
				if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return false;
				throw error;
			}
		});
		if (existing.length > 1) throw new SdlcError('STORE_RECONCILIATION_FAILED', `Ambiguous governor ledgers for ${runId}`);
		if (existing[0]) return existing[0];
	}
	return null;
}
