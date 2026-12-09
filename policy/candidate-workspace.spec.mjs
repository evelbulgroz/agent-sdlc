import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultAuthorizationEnvelope, validateAuthorizationEnvelope } from './authorization.ts';

test('new authorizations freeze and bind the discovered workspace package map', (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-workspace-binding-'));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	fs.mkdirSync(path.join(root, '.agents'));
	fs.mkdirSync(path.join(root, 'pkg'));
	fs.writeFileSync(path.join(root, '.agents/sdlc-host.json'), JSON.stringify({
		schemaVersion: '1.7.0', profileId: 'fixture', repositoryId: 'fixture', adapter: 'script',
		hydration: [['pnpm', 'install']], commands: [['pnpm', 'test']], workspace: { directories: ['pkg'] },
		verify: { argv: ['pnpm', 'test'], coverage: { mode: 'all' } },
	}));
	const auth = createDefaultAuthorizationEnvelope({
		runId: '2026-11-01-workspace', approvedSpecHash: 'a'.repeat(64), baseCommitSha: 'b'.repeat(40),
		rootDir: root, allowedPackages: ['pkg'], allowedPathPrefixes: ['pkg'], now: new Date('2026-11-01T00:00:00Z'),
	});
	assert.deepEqual(auth.candidateWorkspace, [{ path: 'pkg', packageId: 'pkg' }]);
	const tampered = structuredClone(auth);
	tampered.candidateWorkspace[0].packageId = 'other';
	assert.throws(() => validateAuthorizationEnvelope(tampered, { rootDir: root, now: new Date('2026-11-01T01:00:00Z') }),
		(error) => error.code === 'AUTHORIZATION_INVALID');
});
