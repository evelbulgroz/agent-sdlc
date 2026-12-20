import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fencePilotFixtureLease } from '../persistence/pilot-fixture-lease.ts';
import { startPilotFixtureBridge } from './pilot-fixture-bridge.ts';

const authored = 'src/note.txt';
const unapproved = 'src/not-authored.txt';
const original = 'original\n';
const originalHash = '25718360e05d3c2d0963d1381e9dd4dae5fca789244ee4b9f861adcc0cc96218';
const read = (file) => ({ name: 'read_file', arguments: { path: file } });
const replace = (file, candidateRevision, expectedFileHash) => ({
	name: 'propose_edit',
	arguments: { path: file, candidateRevision, expectedFileHash, change: { kind: 'replace', content: 'updated\n' } },
});
const unpack = (reply) => JSON.parse(reply.result.content[0].text);

function fixtureOptions(t, options = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pilot-bridge-'));
	const cleanup = [];
	t.after(async () => {
		try {
			for (const finish of cleanup) await finish();
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	const workspace = path.join(root, 'checkout');
	const childCwd = path.join(root, 'agent');
	fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
	fs.mkdirSync(childCwd);
	fs.writeFileSync(path.join(workspace, authored), original);
	fs.writeFileSync(path.join(workspace, unapproved), 'untouched\n');
	fs.symlinkSync('note.txt', path.join(workspace, 'src/link.txt'));
	fs.linkSync(path.join(workspace, unapproved), path.join(workspace, 'src/hardlink.txt'));
	const config = {
		worktreeDir: workspace, allowedPathPrefixes: ['src'], readablePaths: [authored, unapproved, 'src/link.txt', 'src/hardlink.txt'],
		lease: { leaseFile: path.join(root, 'lease.sqlite'), attemptId: 'fixture-attempt' },
		authoredPaths: [authored], maxToolCalls: 16, ...options,
	};
	return { config, workspace, childCwd, cleanup };
}

async function sendTool(bridge, params) {
	const response = await fetch(bridge.url, {
		method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
	});
	assert.equal(response.status, 200);
	return response.json();
}

async function fixture(t, options = {}) {
	const { config, workspace, childCwd, cleanup } = fixtureOptions(t, options);
	const bridge = await startPilotFixtureBridge(config);
	cleanup.push(() => bridge.close());
	return { bridge, workspace, childCwd, send: (params) => sendTool(bridge, params) };
}

test('fake subprocess can replace only an exact authored file through the fixture bridge', async (t) => {
	const { bridge, workspace, childCwd } = await fixture(t);
	const code = `
		import assert from 'node:assert/strict';
		import { text } from 'node:stream/consumers';
		const { url, token, authored, unapproved } = JSON.parse(await text(process.stdin));
		async function rpc(method, params) {
			const notification = method === 'notifications/initialized';
			const response = await fetch(url, {
				method: 'POST',
				headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
				body: JSON.stringify({ jsonrpc: '2.0', id: notification ? undefined : 1, method, params }),
			});
			assert.equal(response.status, notification ? 202 : 200);
			if (response.status === 200) return (await response.json()).result;
		}
		const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
		assert.equal(init.protocolVersion, '2025-03-26');
		await rpc('notifications/initialized');
		const listing = await rpc('tools/list');
		assert.deepEqual(listing.tools.map(({ name }) => name), ['read_file', 'propose_edit']);
		const seen = await rpc('tools/call', { name: 'read_file', arguments: { path: authored } });
		const { candidateRevision, hash } = JSON.parse(seen.content[0].text);
		const edit = (path) => rpc('tools/call', { name: 'propose_edit', arguments: {
			path, candidateRevision, expectedFileHash: hash, change: { kind: 'replace', content: 'updated\\n' },
		} });
		const refused = await edit(unapproved);
		const accepted = await edit(authored);
		const stale = await edit(authored);
		console.log(JSON.stringify({ refused, accepted, stale }));
	`;
	const result = await new Promise((resolve, reject) => {
		const child = execFile(process.execPath, ['--input-type=module', '--eval', code], {
			cwd: childCwd, env: {}, timeout: 5000,
		}, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
		child.stdin.end(JSON.stringify({ url: bridge.url, token: bridge.token, authored, unapproved }));
	});
	assert.equal(result.refused.isError, true);
	assert.deepEqual(JSON.parse(result.refused.content[0].text), { reason: 'path-not-approved' });
	assert.equal(JSON.parse(result.accepted.content[0].text).candidateRevision, 1);
	assert.deepEqual(JSON.parse(result.stale.content[0].text), { reason: 'stale-revision' });
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), 'updated\n');
	assert.equal(fs.readFileSync(path.join(workspace, unapproved), 'utf8'), 'untouched\n');
});

test('rejects missing input, empty paths, links and mismatched hashes without mutating the fixture', async (t) => {
	const { send, workspace, bridge } = await fixture(t);
	for (const params of [undefined, read(''), read('src/link.txt'), read('src/hardlink.txt'), read('../checkout/src/note.txt')]) {
		assert.equal((await send(params)).result.isError, true);
	}
	const current = unpack(await send(read(authored)));
	assert.equal(current.candidateRevision, 0);
	assert.equal(current.content, original);
	assert.equal(current.hash, originalHash);
	assert.deepEqual(unpack(await send(replace(authored, 0, '0'.repeat(64)))), { reason: 'stale-file' });
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), original);
	assert.equal(bridge.revokeAndDrain().candidateRevision, 0);
});

test('accepts standard MCP request metadata without relaxing tool arguments', async (t) => {
	const { send } = await fixture(t);
	const call = { ...read(authored), _meta: { progressToken: 1 } };
	assert.equal(unpack(await send(call)).content, original);
	assert.equal((await send({ ...call, _meta: 'invalid' })).result.isError, true);
	assert.equal((await send({ ...call, arguments: { path: authored, _meta: {} } })).result.isError, true);
});

test('shares discovery, paged reads, revision-checked edits, and fixed check feedback with the in-process arm', async (t) => {
	const source = `${'some content\n'.repeat(1890)}sentinel\n`;
	const { config, cleanup, workspace } = fixtureOptions(t, {
		readablePaths: [authored], maxToolCalls: 24,
		async checkSnapshot(files) {
			assert.ok(Object.isFrozen(files));
			assert.deepEqual(Object.keys(files), [authored]);
			return { exitCode: files[authored].endsWith('updated\n') ? 0 : 1, output: 'Fixed check output' };
		},
	});
	fs.writeFileSync(path.join(workspace, authored), source);
	fs.writeFileSync(path.join(workspace, '.git'), 'private fixture metadata\n');
	fs.writeFileSync(path.join(workspace, '..', 'oracle.txt'), 'hidden reference fixture\n');
	const bridge = await startPilotFixtureBridge(config);
	cleanup.push(() => bridge.close());
	const mcp = async (name, args) => {
		const result = unpack(await sendTool(bridge, { name, arguments: args }));
		return 'reason' in result ? { error: result.reason } : result;
	};
	const local = (name, args) => bridge.toolSurface.call(name, args);
	for (const [name, args, expected] of [
		['list_paths', {}, { paths: [authored], candidateRevision: 0 }],
		['read_file', { path: authored, start_line: 1891, end_line: 1892 }, {
			content: 'sentinel', shownStartLine: 1891, shownEndLine: 1892, totalLines: 1892,
			truncated: false, candidateRevision: 0,
		}],
		['read_file', { path: unapproved }, { error: 'path-not-approved' }],
		['read_file', { path: '.git' }, { error: 'path-not-approved' }],
		['read_file', { path: '../oracle.txt' }, { error: 'path-not-approved' }],
		['run_check', null, { error: 'invalid-tool-input-or-file' }],
		['run_check', { candidateRevision: 0, command: 'unexpected' }, { error: 'invalid-tool-input-or-file' }],
		['run_check', { candidateRevision: 0 }, { exitCode: 1, output: 'Fixed check output', candidateRevision: 0 }],
	]) {
		const direct = await local(name, args);
		assert.deepEqual(await mcp(name, args), direct);
		const { hash: _hash, ...visible } = direct;
		assert.deepEqual(visible, expected);
	}
	const first = await local('read_file', { path: authored });
	assert.equal(first.truncated, true);
	const edit = replace(authored, 0, first.hash);
	edit.arguments.change.content = source.replace('sentinel\n', 'updated\n');
	assert.equal((await mcp(edit.name, edit.arguments)).candidateRevision, 1);
	assert.deepEqual(await local(edit.name, edit.arguments), { error: 'stale-revision' });
	assert.deepEqual(await local('run_check', { candidateRevision: 1 }), {
		exitCode: 0, output: 'Fixed check output', candidateRevision: 1,
	});
});

test('fencing cancels an outstanding check on its snapshot without admitting later tools', async (t) => {
	let started;
	const pending = new Promise((resolve) => { started = resolve; });
	const { bridge } = await fixture(t, {
		readablePaths: [authored],
		async checkSnapshot(_files, signal) {
			started(signal);
			await once(signal, 'abort');
			return { exitCode: 0, output: 'must not escape the fence' };
		},
	});
	const result = bridge.toolSurface.call('run_check', { candidateRevision: 0 });
	const signal = await pending;
	assert.deepEqual(await bridge.toolSurface.call('list_paths', {}), { error: 'check-active' });
	assert.equal(bridge.revokeAndDrain().candidateRevision, 0);
	assert.equal(signal.aborted, true);
	assert.deepEqual(await result, { error: 'check-canceled' });
	assert.deepEqual(await bridge.toolSurface.call('list_paths', {}), { error: 'fixture-fenced' });
});

test('MCP can carry an escaped replacement at the parity file limit', async (t) => {
	const { send, workspace } = await fixture(t, {
		readablePaths: [authored],
		checkSnapshot: async () => ({ exitCode: 0, output: '' }),
	});
	const content = '"'.repeat(65_536);
	const edit = replace(authored, 0, originalHash);
	edit.arguments.change.content = content;
	assert.equal(unpack(await send(edit)).candidateRevision, 1);
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), content);
});

test('bounds calls and rejects unauthorized requests and requests finishing after revocation', async (t) => {
	const { bridge, send, workspace } = await fixture(t, { maxToolCalls: 1 });
	assert.equal((await fetch(bridge.url, { method: 'POST' })).status, 401);
	assert.equal((await fetch(bridge.url, {
		method: 'POST',
		headers: { authorization: `Bearer ${bridge.token}`, origin: 'https://example.test' },
	})).status, 403);
	const { hash } = unpack(await send(read(authored)));
	const edit = replace(authored, 0, hash);
	assert.deepEqual(unpack(await send(edit)), { reason: 'call-limit' });
	const body = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: edit });
	const response = await new Promise((resolve, reject) => {
		const pending = request(bridge.url, {
			method: 'POST',
			headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
			timeout: 5000,
		}, (reply) => {
			reply.resume();
			resolve(reply.statusCode);
		});
		pending.on('timeout', () => pending.destroy(new Error('Fixture request timed out')));
		pending.on('error', reject);
		pending.write(body.slice(0, 5), () => {
			bridge.revokeAndDrain();
			pending.end(body.slice(5));
		});
	});
	assert.equal(response, 401);
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), original);
});

test('fences the exact attempt after losing the bridge process and rejects reissuing its lease', { timeout: 7000 }, async (t) => {
	const { config, workspace, childCwd, cleanup } = fixtureOptions(t);
	const moduleUrl = new URL('./pilot-fixture-bridge.ts', import.meta.url).href;
	const child = spawn(process.execPath, ['--input-type=module', '--eval', `
		import { text } from 'node:stream/consumers';
		import { startPilotFixtureBridge } from ${JSON.stringify(moduleUrl)};
		const { url, token } = await startPilotFixtureBridge(JSON.parse(await text(process.stdin)));
		console.log(JSON.stringify({ url, token }));
	`], { cwd: childCwd, env: {}, stdio: ['pipe', 'pipe', 'inherit'] });
	const exited = once(child, 'exit');
	cleanup.push(async () => {
		if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
		await exited;
	});
	const lines = createInterface({ input: child.stdout });
	const ready = Promise.race([
		once(lines, 'line').then(([line]) => JSON.parse(line)),
		exited.then(() => { throw new Error('Fixture bridge exited before readiness'); }),
	]);
	child.stdin.end(JSON.stringify(config));
	const bridge = await ready;
	assert.equal(unpack(await sendTool(bridge, replace(authored, 0, originalHash))).candidateRevision, 1);
	child.kill('SIGKILL');
	assert.deepEqual(await exited, [null, 'SIGKILL']);

	assert.throws(() => fencePilotFixtureLease({ ...config.lease, attemptId: 'another-attempt' }), /attempt mismatch/);
	const receipt = fencePilotFixtureLease(config.lease);
	assert.equal(receipt.candidateRevision, 1);
	assert.equal(receipt.candidateUncertain, false);
	assert.match(receipt.evidenceHash, /^[a-f0-9]{64}$/);
	assert.deepEqual(fencePilotFixtureLease(config.lease), receipt);
	await assert.rejects(startPilotFixtureBridge(config), { code: 'EEXIST' });
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), 'updated\n');
});

test('an externally fenced attempt cannot edit through its still-running bridge', async (t) => {
	const { config, workspace, cleanup } = fixtureOptions(t);
	const bridge = await startPilotFixtureBridge(config);
	cleanup.push(() => bridge.close());
	assert.equal(fencePilotFixtureLease(config.lease).candidateRevision, 0);
	const response = await fetch(bridge.url, {
		method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
		body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: replace(authored, 0, originalHash) }),
	});
	assert.equal(response.status, 401);
	assert.equal(fs.readFileSync(path.join(workspace, authored), 'utf8'), original);
});
