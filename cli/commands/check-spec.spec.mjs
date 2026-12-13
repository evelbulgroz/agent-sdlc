import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { runCli } from '../cli.ts';
import { REPOSITORY_ROOT } from '../../persistence/run-paths.ts';
import { RoleRegistry } from '../../roles/role-registry.ts';
import { slug, completeSpecMarkdown, completeSpecJson, runCheckSpec, throwingGovernor } from '../../testing/cli-test-support.ts';
import { pinnedToolsManifest } from '../../testing/task-planner-fixtures.ts';

test('CLI check-spec rejects a slice goal that would exceed the 256 character task title limit', async () => {
	const manifest = pinnedToolsManifest();
	manifest.slices[0].goal = 'x'.repeat(260);
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-title-'));
	const goalPath = path.join(directory, 'goal.json');
	const manifestPath = path.join(directory, 'tasks.json');
	try {
		fs.writeFileSync(goalPath, JSON.stringify(completeSpecJson({ touchedSurfaces: ['tools/agent-sdlc'] })));
		fs.writeFileSync(manifestPath, JSON.stringify(manifest));
		const outcome = await runCli(
			[
				'check-spec',
				'--goal-file',
				goalPath,
				'--task-plan-file',
				manifestPath,
				'--json',
			],
			{ rootDir: REPOSITORY_ROOT },
		);
		assert.equal(outcome.exitCode, 64);
		assert.equal(outcome.result.error.code, 'TASK_PLAN_INVALID');
		assert.match(outcome.result.error.message, /derived title/);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('CLI check-spec rejects same-package tasks that have no dependency path between them', async () => {
	const manifest = pinnedToolsManifest();
	manifest.tasks = [
		{ ...manifest.tasks[0], taskId: 'weather-track-samples-task', dependsOn: [] },
		{ ...manifest.tasks[0], taskId: 'weather-backfill-task', dependsOn: [] },
	];
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-concurrent-'));
	const goalPath = path.join(directory, 'goal.json');
	const manifestPath = path.join(directory, 'tasks.json');
	try {
		fs.writeFileSync(goalPath, JSON.stringify(completeSpecJson({ touchedSurfaces: ['tools/agent-sdlc'] })));
		fs.writeFileSync(manifestPath, JSON.stringify(manifest));
		const outcome = await runCli(
			[
				'check-spec',
				'--goal-file',
				goalPath,
				'--task-plan-file',
				manifestPath,
				'--json',
			],
			{ rootDir: REPOSITORY_ROOT },
		);
		assert.equal(outcome.exitCode, 64);
		assert.equal(outcome.result.error.code, 'TASK_PLAN_INVALID');
		assert.match(outcome.result.error.message, /Concurrent tasks/);
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

test('@ac AC-18 policy README documents the closed bounded-plan authoring path', () => {
	const policyReadme = fs.readFileSync(
		path.join(REPOSITORY_ROOT, 'policy/README.md'),
		'utf8',
	);
	assert.match(policyReadme, /--task-plan-file <path>/);
	assert.match(policyReadme, /schemaVersion: "1\.0\.0"/);
	assert.match(policyReadme, /`enabling`/);
	assert.match(policyReadme, /`vertical`/);
	assert.match(policyReadme, /`activation`/);
});

test('@ac AC-01 check-spec reports a ready host-led file', async () => {
	const outcome = await runCheckSpec(['--goal', JSON.stringify(completeSpecJson()), '--json']);
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ok, true);
	assert.equal(outcome.result.ready, true);
	assert.equal(outcome.result.completeness.complete, true);
	assert.equal(outcome.result.acceptanceCriteriaQuality.complete, true);
	assert.equal(outcome.result.error?.code, undefined);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('@ac AC-02 check-spec reports missing fields without creating a run', async () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-spec-'));
	try {
		const goalFile = path.join(tempDir, 'incomplete.md');
		fs.writeFileSync(goalFile, completeSpecMarkdown({ nonGoals: [] }));
		const outcome = await runCheckSpec(['--goal-file', goalFile, '--json']);
		assert.equal(outcome.exitCode, 2);
		assert.equal(outcome.result.ok, true);
		assert.equal(outcome.result.ready, false);
		assert.equal(outcome.result.completeness.complete, false);
		assert.ok(outcome.result.completeness.missingFields.includes('nonGoals'));
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('@ac AC-03 check-spec blocks readiness on ungrammatical criteria', async () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-spec-'));
	try {
		const goalFile = path.join(tempDir, 'ungrammatical.md');
		fs.writeFileSync(
			goalFile,
			completeSpecMarkdown({
				acceptanceCriteria: ['AC-1: Outcome. Given input. Then result.'],
			}),
		);
		const outcome = await runCheckSpec(['--goal-file', goalFile, '--json']);
		assert.equal(outcome.exitCode, 2);
		assert.equal(outcome.result.ready, false);
		assert.equal(outcome.result.acceptanceCriteriaQuality.complete, false);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('@ac AC-04 check-spec fails closed on non-allowlisted headings', async () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-spec-'));
	try {
		const goalFile = path.join(tempDir, 'renamed.md');
		fs.writeFileSync(
			goalFile,
			['# Intent', '', '## Goal', '', 'Ship the slice', '', '## Scope & Owning Context', '', 'Tooling', ''].join(
				'\n',
			),
		);
		const outcome = await runCheckSpec(['--goal-file', goalFile, '--json']);
		assert.equal(outcome.exitCode, 64);
		assert.equal(outcome.result.ok, false);
		assert.equal(outcome.result.error.code, 'INVALID_INPUT');
		assert.match(outcome.result.error.message, /Scope & Owning Context/);
		assert.match(outcome.result.error.message, /Owning context/);
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('@ac AC-05 check-spec fails closed on extra JSON draft keys', async () => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-check-spec-'));
	try {
		const goalFile = path.join(tempDir, 'extra.json');
		fs.writeFileSync(
			goalFile,
			JSON.stringify(completeSpecJson({ approvedSpecHash: 'a'.repeat(64) })),
		);
		const outcome = await runCheckSpec(['--goal-file', goalFile]);
		assert.equal(outcome.exitCode, 64);
		assert.equal(outcome.result.ok, false);
		assert.equal(outcome.result.error.code, 'INVALID_CONTRACT');
	} finally {
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test('@ac AC-06 check-spec does not contact the governor', async () => {
	const outcome = await runCheckSpec(['--goal', JSON.stringify(completeSpecJson())]);
	assert.equal(outcome.exitCode, 0);
	assert.notEqual(outcome.result.error?.code, 'GOVERNOR_UNAVAILABLE');
	assert.equal(outcome.result.ready, true);
});

test('@ac AC-07 check-spec rejects conflicting goal flags', async () => {
	const outcome = await runCheckSpec([
		'--goal',
		'Ship the slice',
		'--goal-file',
		'docs/specs/retired/recent-billing-sessions-list.md',
	]);
	assert.equal(outcome.exitCode, 64);
	assert.equal(outcome.result.ok, false);
	assert.equal(outcome.result.error.code, 'INVALID_INPUT');
});

test('@ac AC-08 check-spec rejects a missing goal file', async () => {
	const missing = path.join(os.tmpdir(), `sdlc-check-spec-missing-${crypto.randomUUID()}.md`);
	const outcome = await runCheckSpec(['--goal-file', missing]);
	assert.equal(outcome.exitCode, 64);
	assert.equal(outcome.result.error.code, 'INVALID_INPUT');
});

test('@ac AC-10 package CLI usage and README document check-spec --goal-file', () => {
	const readme = fs.readFileSync(
		path.join(REPOSITORY_ROOT, 'README.md'),
		'utf8',
	);
	assert.match(readme, /agent-sdlc check-spec --goal-file/);
});

test('@ac AC-11 check-spec rejects oversized inline --goal', async () => {
	const maxGoalBytes = new RoleRegistry({ rootDir: REPOSITORY_ROOT }).load().workflow.limits
		.maxGoalBytes;
	const outcome = await runCheckSpec(['--goal', 'x'.repeat(maxGoalBytes + 1)]);
	assert.equal(outcome.exitCode, 64);
	assert.equal(outcome.result.error.code, 'INVALID_INPUT');
	assert.match(outcome.result.error.message, /exceeds configured size limit/);
});

function newlineCount(filePath) {
	const data = fs.readFileSync(filePath);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	return { lines, bytes: data.length };
}

async function runSizedSpec({ files, surfaces, criteria, linkParent }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-spec-size-'));
	try {
		const profile = JSON.parse(fs.readFileSync(path.join(REPOSITORY_ROOT, '.agents/sdlc-host.json'), 'utf8'));
		for (const key of ['allowedPathRoots', 'repositoryScopes']) {
			if (!profile.workspace[key].includes('pkg')) profile.workspace[key].push('pkg');
		}
		profile.workspace.singlePackages = [...(profile.workspace.singlePackages ?? []), 'pkg'];
		fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
		fs.writeFileSync(path.join(root, '.agents/sdlc-host.json'), JSON.stringify(profile));
		fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
		fs.writeFileSync(path.join(root, 'pkg/package.json'), JSON.stringify({
			name: 'pkg',
			scripts: { test: 'node --test' },
		}));
		for (const [rel, size] of Object.entries(files)) {
			const absolute = path.join(root, rel);
			if (size === 'dir') fs.mkdirSync(absolute, { recursive: true });
			else {
				fs.mkdirSync(path.dirname(absolute), { recursive: true });
				fs.writeFileSync(absolute, Buffer.alloc(size));
			}
		}
		if (typeof linkParent === 'string') {
			const link = path.join(root, linkParent);
			const target = path.join(root, `${linkParent}-real`);
			fs.renameSync(link, target);
			fs.symlinkSync(target, link);
		}
		const goal = JSON.stringify(completeSpecJson({
			owningContext: 'pkg',
			touchedSurfaces: surfaces,
			...(criteria ? { acceptanceCriteria: criteria } : {}),
		}));
		return await runCli(['check-spec', '--goal', goal, '--json'], { rootDir: root, governor: throwingGovernor() });
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

test('@ac AC-01 @case AC-01.1 check-spec blocks a 24577-byte implementation file', async () => {
	const outcome = await runSizedSpec({ files: { 'pkg/page.tsx': 24577 }, surfaces: ['pkg/page.tsx'] });
	assert.equal(outcome.exitCode, 2);
	assert.equal(outcome.result.ok, true);
	assert.equal(outcome.result.ready, false);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, [
		{ path: 'pkg/page.tsx', bytes: 24577, excused: false },
	]);
});

test('@ac AC-01 @case AC-01.2 check-spec allows a 24576-byte implementation file', async () => {
	const outcome = await runSizedSpec({ files: { 'pkg/page.tsx': 24576 }, surfaces: ['pkg/page.tsx'] });
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('@ac AC-01 @case AC-01.3 check-spec skips an oversized test file', async () => {
	const outcome = await runSizedSpec({ files: { 'pkg/page.spec.ts': 24577 }, surfaces: ['pkg/page.spec.ts'] });
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('@ac AC-01 @case AC-01.4 check-spec skips a directory and a missing path', async () => {
	const outcome = await runSizedSpec({ files: { pkg: 'dir' }, surfaces: ['pkg', 'pkg/absent.tsx'] });
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('check-spec skips an oversized file reached through a symlinked parent', async () => {
	const outcome = await runSizedSpec({
		files: { 'pkg/page.tsx': 24577 },
		surfaces: ['pkg/page.tsx'],
		linkParent: 'pkg',
	});
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('@ac AC-01 @case AC-01.5 check-spec allows a 20481-byte implementation file', async () => {
	const outcome = await runSizedSpec({ files: { 'pkg/page.tsx': 20481 }, surfaces: ['pkg/page.tsx'] });
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, []);
});

test('@ac AC-02 @case AC-02.1 one criterion line excuses the oversized path', async () => {
	const outcome = await runSizedSpec({
		files: { 'pkg/page.tsx': 24577 },
		surfaces: ['pkg/page.tsx'],
		criteria: ['AC-01: The oversized file is excused. Given pkg/page.tsx stays at most 24576 bytes. Then ready is true.'],
	});
	assert.equal(outcome.exitCode, 0);
	assert.equal(outcome.result.ready, true);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, [
		{ path: 'pkg/page.tsx', bytes: 24577, excused: true },
	]);
});

test('@ac AC-02 @case AC-02.2 a split path and phrase do not excuse the file', async () => {
	const outcome = await runSizedSpec({
		files: { 'pkg/page.tsx': 24577 },
		surfaces: ['pkg/page.tsx'],
		criteria: [
			'AC-01: The page is measured. Given pkg/page.tsx exists. Then the scan lists that file.',
			'AC-02: The ceiling is named. Given a packet limit. Then the note says at most 24576 bytes.',
		],
	});
	assert.equal(outcome.exitCode, 2);
	assert.equal(outcome.result.ready, false);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, [
		{ path: 'pkg/page.tsx', bytes: 24577, excused: false },
	]);
});

test('@ac AC-02 @case AC-02.3 a longer backup token does not excuse the measured file', async () => {
	const outcome = await runSizedSpec({
		files: { 'pkg/page.tsx': 24577 },
		surfaces: ['pkg/page.tsx'],
		criteria: ['AC-01: The backup is split. Given pkg/page.tsx.backup stays at most 24576 bytes. Then that backup is excused.'],
	});
	assert.equal(outcome.exitCode, 2);
	assert.equal(outcome.result.ready, false);
	assert.deepEqual(outcome.result.oversizedImplementationFiles, [
		{ path: 'pkg/page.tsx', bytes: 24577, excused: false },
	]);
});

test('@ac AC-04 check-spec files stay inside the navigability budget', () => {
	for (const name of ['cli/commands/maintenance.ts', 'cli/commands/check-spec.spec.mjs']) {
		const measured = newlineCount(path.join(REPOSITORY_ROOT, name));
		assert.ok(measured.lines <= 500 && measured.bytes <= 20480, `${name} ${measured.lines} lines ${measured.bytes} bytes`);
	}
	const primitives = fs.readFileSync(path.join(REPOSITORY_ROOT, 'policy/contracts/quality-primitives.ts'), 'utf8');
	assert.match(primitives, /maxPacketBytes:\s*z\.literal\((24_576|PACKET_MAX_BYTES)\)/);
});
