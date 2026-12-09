import fs from 'node:fs';
import path from 'node:path';

export type ReceiptIdentity = string | 'missing' | null;

export function receiptIdentity(worktreeDir: string, resultPath: string | undefined): ReceiptIdentity {
	if (!resultPath) return null;
	try {
		const root = fs.realpathSync(worktreeDir);
		const target = path.resolve(root, resultPath);
		if (!target.startsWith(`${root}${path.sep}`)) return null;
		const targetParent = path.dirname(target);
		let parent = targetParent;
		for (;;) {
			try {
				const resolved = fs.realpathSync(parent);
				if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return null;
				if (parent !== targetParent) return 'missing';
				break;
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root) return null;
				parent = path.dirname(parent);
			}
		}
		let stat: fs.BigIntStats;
		try {
			stat = fs.lstatSync(target, { bigint: true });
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
			return null;
		}
		if (!stat.isFile() || stat.nlink !== 1n) return null;
		return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
	} catch {
		return null;
	}
}

export function receiptChanged(before: ReceiptIdentity, after: ReceiptIdentity): boolean {
	return before !== null && after !== null && after !== 'missing' && before !== after;
}
