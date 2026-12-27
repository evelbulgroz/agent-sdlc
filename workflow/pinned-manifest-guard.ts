import { selectPreparationPlan } from '../host/verification-preparation.ts';
import type { VerificationPreparationConfig } from '../host/verification-preparation-schema.ts';
import { SdlcError } from '../policy/errors.ts';
import { createRouteGitReader } from './route-base-tree.ts';
import type { GitCliFn } from './git-manager.ts';

const MANIFEST_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
	'overrides', 'resolutions', 'pnpm', 'packageManager'] as const;
const ROOT_FILES = ['pnpm-lock.yaml', 'pnpm-workspace.yaml'];
const MAX_BYTES = 4 * 1024 * 1024;

function stale(reason: string, path: string): never {
	throw new SdlcError('TASK_EXECUTION_FAILED', 'Candidate invalidates the prepared dependency layer',
		{ reason: 'PINNED_LAYER_STALE', staleReason: reason, path });
}

function manifestFields(text: string): string {
	try {
		const parsed: unknown = JSON.parse(text);
		const record = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
		return JSON.stringify(MANIFEST_FIELDS.map(field => record[field] ?? null));
	} catch {
		return text;
	}
}

/** Denies a candidate that changes what the host-installed layer was built from; a dirty install is still mounted. */
export function assertPinnedLayerCurrent({ rootDir, gitCli, config, targetPackage, baseTreeSha, candidateTreeSha }: {
	rootDir: string; gitCli?: GitCliFn; config: VerificationPreparationConfig | undefined | null;
	targetPackage: string; baseTreeSha: string; candidateTreeSha: string;
}): void {
	const plan = selectPreparationPlan(config, [targetPackage]);
	if (!plan.prerequisites?.length) return;
	const read = createRouteGitReader(rootDir, gitCli);
	const changed = read(['diff-tree', '-r', '-z', '--name-only', '--no-renames', baseTreeSha, candidateTreeSha], MAX_BYTES)
		.toString('utf8').split('\0').filter(Boolean);
	const buildRoots = plan.steps.map(step => step.packagePath).filter(entry => entry !== '.');
	const wholeRepositoryBuild = plan.steps.some(step => step.packagePath === '.');
	for (const file of changed) {
		if (wholeRepositoryBuild || buildRoots.some(root => file === root || file.startsWith(`${root}/`))) stale('build-package-changed', file);
		if (ROOT_FILES.includes(file)) stale('lockfile-changed', file);
		if (file === 'package.json' || file.endsWith('/package.json')) {
			const show = (tree: string) => {
				try { return read(['show', `${tree}:${file}`], MAX_BYTES).toString('utf8'); } catch { return ''; }
			};
			if (manifestFields(show(baseTreeSha)) !== manifestFields(show(candidateTreeSha))) stale('manifest-changed', file);
		}
	}
}
