import fs from 'node:fs';
import path from 'node:path';
import { completeProposal } from '../../test-support-fixtures.ts';

export const pkg = 'services/billing';
export const note = `${pkg}/src/pilot-note.mjs`;
export const oracle = `${pkg}/src/pilot-note.spec.mjs`;
export const policyPath = '.agents/model-usage-policy.json';
export const obligationsFile = 'pilot-obligations.json';
export const testArgv = [process.execPath, '--test', '--test-reporter=tap', oracle];
export const criterion = 'AC-01: The note is enabled. Given an authorized candidate. Then the note is enabled. Cases: AC-01.1: note-enabled.';

export const edits = [
	{ path: note, before: 'export const enabled = false;\n', after: 'export const enabled = true;\n' },
	{ path: oracle, before: '// Reserved fixture test file.\n', after: `
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enabled } from './pilot-note.mjs';
test('note-enabled @ac AC-01 @case AC-01.1', () => assert.equal(enabled, true));
` },
];

export const proposal = completeProposal({ owningContext: 'Billing', touchedSurfaces: [note, oracle] });

export const taskManifest = {
	schemaVersion: '1.0.0',
	slices: [{ sliceId: 'behavior', kind: 'vertical', goal: 'Enable the note', acceptanceCriteria: ['AC-01'], dependsOn: [] }],
	tasks: [{
		taskId: 'enable-note', sliceId: 'behavior', targetPackage: pkg, authoredPaths: [note, oracle],
		pathPrefixes: [note, oracle], generatedOutputs: [], dependsOn: [], deliveryLayers: ['application'],
		dependencyMutations: [], generatorCommand: null, verificationCommand: ['pnpm', '--filter', pkg, 'test'],
		shadowPaths: { unhappy: 'invalid state', timeout: 'late result', empty: 'empty note', boundary: 'disabled note' },
	}],
};

export function seedActivationBase(root, bundledPolicy) {
	const abs = relative => path.join(root, relative);
	fs.copyFileSync(bundledPolicy, abs(policyPath));
	fs.mkdirSync(path.dirname(abs(note)), { recursive: true });
	for (const { path: file, before } of edits) fs.writeFileSync(abs(file), before);
	const profilePath = abs('.agents/sdlc-host.json');
	const host = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
	host.schemaVersion = '1.7.0';
	host.productEvidence = {
		packageRoot: pkg, commands: { unit: {
			argv: [process.execPath, '--test', '--test-reporter=junit',
				'--test-reporter-destination={reportPath}', path.relative(pkg, oracle)],
			cwd: pkg, layer: 'unit', pins: [{ file: 'package.json' }],
		} },
	};
	fs.writeFileSync(profilePath, JSON.stringify(host));
	fs.writeFileSync(abs(obligationsFile), JSON.stringify({
		schemaVersion: '1.0.0',
		obligations: [{
			obligationId: 'note-enabled', criterionId: 'AC-01', caseId: 'AC-01.1', ownerTaskId: 'enable-note',
			layer: 'unit', profileId: 'unit', testFile: oracle, implementationPaths: [note], caseKey: 'note-enabled',
			observableOutcome: 'The note is enabled.', setupAction: 'Read the note flag.', expectedResult: 'The flag is true.',
		}],
	}));
}
