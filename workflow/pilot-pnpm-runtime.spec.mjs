import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { computeWorktreeDigest } from '../execution/minimal-verification.ts';
import { loadPilotOperatorKey } from './pilot-operator-authorization.ts';
import { createPilotPnpmChecks, runPreparedPnpmPilotPair, runSignedPnpmPilotPair } from './pilot-pnpm-runtime.ts';

const packagePath = 'packages/web';
const packageCommand = ['pnpm', '--filter', '@pilot-fixture/web', 'run', 'test'];
const file = `${packagePath}/src/example.test.ts`;
const second = `${packagePath}/src/second.ts`;
const task = { taskId: 'approved-stage', authoredPaths: [file], acceptanceCriteria: ['The approved case passes.'] };
const follow = { taskId: 'followup', authoredPaths: [second], acceptanceCriteria: ['The follow-up passes.'] };
const launch = { arm: 'api' };
const packageHash = 'a'.repeat(64);

test('prepared production dispatch is disabled before accessing any task inputs', async () => {
	const inaccessible = new Proxy({}, { get: () => assert.fail('disabled launcher accessed input') });
	await assert.rejects(runPreparedPnpmPilotPair(inaccessible, inaccessible), { code: 'OPERATION_NOT_PERMITTED' });
});

test('only an operator-owned, fingerprint-pinned Ed25519 public key file can reach signed launch validation', async t => {
	const root = fs.mkdtempSync('/tmp/sdlc-operator-key-');
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const { publicKey } = generateKeyPairSync('ed25519');
	const publicKeyPath = path.join(root, 'operator.pem');
	const publicKeySpkiSha256 = createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
	const trust = { publicKeyPath, publicKeySpkiSha256 };
	const pem = publicKey.export({ type: 'spki', format: 'pem' });
	fs.writeFileSync(publicKeyPath, pem, { flag: 'wx', mode: 0o600 });
	assert.equal(loadPilotOperatorKey(trust).export({ type: 'spki', format: 'pem' }), pem);
	const symlink = path.join(root, 'linked.pem');
	fs.symlinkSync(publicKeyPath, symlink);
	for (const operatorTrust of [
		undefined, { ...trust, publicKeyPath: 'operator.pem' }, { ...trust, publicKeyPath: symlink },
		{ ...trust, publicKeyPath: `${publicKeyPath}.missing` }, { ...trust, publicKeySpkiSha256: '' },
		{ ...trust, publicKeySpkiSha256: '0'.repeat(64) },
	]) {
		await assert.rejects(runSignedPnpmPilotPair({ get input() { return assert.fail('untrusted key reached request'); } },
			{ signal: new AbortController().signal, operatorTrust }, () => assert.fail('untrusted key reached owner')),
		{ code: 'AUTHORIZATION_INVALID' });
	}
	fs.chmodSync(publicKeyPath, 0o622);
	assert.throws(() => loadPilotOperatorKey(trust), { code: 'AUTHORIZATION_INVALID' });
	fs.chmodSync(publicKeyPath, 0o600);
	const replacement = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
	fs.writeFileSync(publicKeyPath, replacement);
	assert.throws(() => loadPilotOperatorKey(trust), { code: 'AUTHORIZATION_INVALID' });
	fs.writeFileSync(publicKeyPath, '');
	assert.throws(() => loadPilotOperatorKey(trust), { code: 'AUTHORIZATION_INVALID' });
});

function fixture(t, run, allowedPackages = [packagePath]) {
	const root = fs.mkdtempSync('/tmp/sdlc-pnpm-check-test-');
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const candidate = path.join(root, 'api');
	const write = (dir, data) => {
		fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
		for (const [part, text] of Object.entries(data)) fs.writeFileSync(path.join(dir, part), text);
	};
	write(candidate, { [file]: 'first candidate\n', [second]: 'second base\n' });
	const digest = () => computeWorktreeDigest(candidate, [file, second]);
	const checks = createPilotPnpmChecks({
		brief: { schemaVersion: '2.0.0', tasks: [task, follow] },
		signal: new AbortController().signal, packageHash, allowedPackages,
		workspace: {
			scratchDir: root, candidates: { api: candidate }, readBaseFile: key => Buffer.from(key === file ? 'first base\n' : 'second base\n'),
			async withVerificationTree(taskId, overlay, verify) {
				assert.deepEqual(Object.keys(overlay).sort(), (taskId === task.taskId ? [file] : [file, second].sort()));
				const dir = fs.mkdtempSync(path.join(root, 'check-'));
				write(dir, { [file]: 'first base\n', [second]: 'second base\n', ...overlay });
				return verify(dir);
			},
		},
		runner: { run, packagePath, command: packageCommand },
	});
	return { candidate, checks, digest, write };
}

test('rejects verification for a workspace package outside the exact approved package list', t => {
	for (const allowed of [[], ['packages/other'], [packagePath, 'packages/other']]) {
		assert.throws(() => fixture(t, () => assert.fail('must not run'), allowed), { code: 'AUTHORIZATION_INVALID' });
	}
});

test('the executor consumes only the fixed isolated gate and final QA reuses the actual final full-package result', async t => {
	let invocations = 0;
	const { candidate, checks, digest, write } = fixture(t, async (dir, approvedHash, signal) => {
		assert.equal(approvedHash, packageHash);
		assert.equal(signal.aborted, false);
		assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), 'first candidate\n');
		assert.equal(fs.readFileSync(path.join(dir, second), 'utf8'), ++invocations === 1 ? 'second base\n' : 'second candidate\n');
		return { exitCode: 0, output: 'passed', report: 'package report' };
	});
	const [command, ...args] = packageCommand;
	const first = await checks.prepareTask(launch, task);
	assert.throws(() => first.execCli(command, args, { cwd: candidate }), /No current pilot package check/);
	assert.equal((await first.checkSnapshot({ [file]: 'first candidate\n' }, new AbortController().signal)).exitCode, 0);
	assert.equal(first.execCli(command, args, { cwd: candidate }), 'passed');
	assert.throws(() => first.execCli('node', args, { cwd: candidate }), /No current/);
	assert.equal(await first.verify(), true);
	await assert.rejects(checks.reviewEvidence(launch, digest()), /No final full-package receipt/);
	write(candidate, { [second]: 'second candidate\n' });
	assert.throws(() => first.execCli(command, args, { cwd: candidate }), /No current/);
	const final = await checks.prepareTask(launch, follow);
	assert.equal((await final.checkSnapshot({ [second]: 'second candidate\n' }, new AbortController().signal)).exitCode, 0);
	assert.equal(await final.verify(), true);
	const review = await checks.reviewEvidence(launch, digest());
	assert.equal(invocations, 2);
	assert.match(review.diff, /-second base\n\+second candidate/u);
	assert.deepEqual(review.receipts.map(({ taskId, candidateDigest, exitCode }) => [taskId, candidateDigest, exitCode]),
		[['approved-stage', digest(), 0], ['followup', digest(), 0]]);
});

test('a successful process cannot attest a snapshot it changed', async t => {
	const { checks } = fixture(t, async dir => {
		fs.writeFileSync(path.join(dir, file), 'changed during test\n');
		return { exitCode: 0, output: 'green', report: 'untrusted' };
	});
	const stage = await checks.prepareTask(launch, task);
	assert.equal((await stage.checkSnapshot({ [file]: 'first candidate\n' }, new AbortController().signal)).exitCode, 1);
	assert.equal(await stage.verify(), false);
});
