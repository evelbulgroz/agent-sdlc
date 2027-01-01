import fs from 'node:fs';
import path from 'node:path';
import { runsRootDir } from '../../persistence/run-paths.ts';
import { SdlcError } from '../../policy/errors.ts';
import type { ParsedArguments } from '../arguments.ts';
import { exportRunFixture, fixtureStdoutHash } from '../run-fixture-export.ts';
import type { CommandDispatchOptions } from './index.ts';

/** Writes the sanitized, allowlisted replay fixture of a run; the run directory is read through a scratch copy. */
export function runExportFixture(parsed: ParsedArguments, options: CommandDispatchOptions): Record<string, unknown> {
	const runId = parsed.values.get('--run');
	if (!runId) throw new SdlcError('INVALID_INPUT', 'run export-fixture requires --run <run-id>');
	const rawRunDir = parsed.values.get('--run-dir');
	const runDir = rawRunDir ? path.resolve(options.rootDir, rawRunDir) : path.join(runsRootDir(options.rootDir), runId);
	if (!fs.existsSync(runDir)) throw new SdlcError('INVALID_INPUT', `run directory does not exist: ${runDir}`);
	const text = exportRunFixture(runDir, runId);
	const rawDest = parsed.values.get('--dest');
	const base = { runId, bytes: Buffer.byteLength(text), stdoutHash: fixtureStdoutHash(text) };
	if (!rawDest) return { ...base, fixture: JSON.parse(text) };
	const dest = path.resolve(options.rootDir, rawDest);
	if (fs.existsSync(dest) && !parsed.booleans.has('--overwrite')) {
		throw new SdlcError('INVALID_INPUT', `destination exists (use --overwrite): ${dest}`);
	}
	fs.writeFileSync(dest, text);
	return { ...base, dest };
}
