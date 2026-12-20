import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:http';
import { createServer, createConnection } from 'node:net';

export async function forwardFixtureSocket(listen, target) {
	const sockets = new Set();
	const server = createServer((client) => {
		const peer = createConnection(target);
		sockets.add(client);
		sockets.add(peer);
		for (const [left, right] of [[client, peer], [peer, client]]) {
			left.on('error', () => right.destroy());
			left.once('close', () => { sockets.delete(left); right.destroy(); });
			left.pipe(right);
		}
	});
	server.listen(listen);
	await once(server, 'listening');
	return () => new Promise(resolve => {
		server.close(resolve);
		for (const socket of sockets) socket.destroy();
	});
}

async function runIsolatedCodex() {
	const [hostNet, version, privateFile, providerPort, bridgePort, hiddenPaths, transport, ...argv] = process.argv.slice(2);
	assert.ok(['connect', 'direct'].includes(transport));
	const noBridge = bridgePort === '0';
	assert.ok(!noBridge || transport === 'connect');
	const approved = transport === 'connect' ? [...(noBridge ? [] : ['AGENT_SDLC_BRIDGE_TOKEN']), 'CODEX_API_KEY', 'CODEX_HOME'] :
		['CODEX_HOME', 'FIXTURE_BRIDGE_TOKEN', 'FIXTURE_KEY'];
	assert.deepEqual(Object.keys(process.env).sort(), [...approved, 'HOME', 'PATH', 'PWD'],
		'sandbox environment must contain only fixture keys');
	assert.notEqual(fs.readlinkSync('/proc/self/ns/net'), hostNet);
	const probeOptions = { encoding: 'utf8', env: { HOME: '/home/fixture', PATH: '/usr/bin' } };
	assert.deepEqual(JSON.parse(execFileSync('/usr/sbin/ip', ['-j', 'link'], probeOptions)).map(x => x.ifname), ['lo']);
	assert.equal(execFileSync('/codex', ['--version'], probeOptions).trim(), `codex-cli ${version}`);
	for (const file of [privateFile, '/engine', '/governor', '/tmp/candidate', '/sys/fs/cgroup', ...JSON.parse(hiddenPaths)]) {
		assert.equal(fs.existsSync(file), false, `unexpected mount: ${file}`);
	}
	const stopProvider = await forwardFixtureSocket({ host: '127.0.0.1', port: Number(providerPort) }, { path: '/sockets/provider.sock' });
	try {
		if (transport === 'connect') {
			const probe = request({ host: '127.0.0.1', port: Number(providerPort), method: 'CONNECT',
				path: 'github.com:443', headers: { host: 'github.com:443' } });
			const denial = once(probe, 'connect');
			probe.setTimeout(3000, () => probe.destroy(new Error('CONNECT denial timed out')));
			probe.end();
			const [response, socket] = await denial;
			socket.destroy();
			assert.equal(response.statusCode, 403, 'proxy accepted a non-vendor CONNECT');
		}
		if (noBridge) assert.equal(fs.existsSync('/sockets/bridge.sock'), false);
		const stopBridge = noBridge ? null
			: await forwardFixtureSocket({ host: '127.0.0.1', port: Number(bridgePort) }, { path: '/sockets/bridge.sock' });
		try {
			const env = { ...process.env };
			if (transport === 'connect') Object.assign(env, {
				HTTPS_PROXY: `http://127.0.0.1:${providerPort}`,
				NO_PROXY: '127.0.0.1', SSL_CERT_FILE: '/fixture-ca.crt',
			});
			if (fs.existsSync('/model-observation.jsonl')) {
				assert.equal(transport, 'connect');
				env.CODEX_PILOT_MODEL_OBSERVATIONS = '/model-observation.jsonl';
			}
			const child = spawn('/codex', argv, { stdio: 'inherit', env });
			const [code] = await once(child, 'close');
			assert.equal(fs.existsSync('unexpected-direct-edit'), false);
			assert.equal(fs.existsSync('/artifacts/unexpected-execution'), false);
			process.exitCode = code ?? 1;
		} finally {
			await stopBridge?.();
		}
	} finally {
		await stopProvider();
	}
}

if (process.argv[1] === '/relay.mjs') await runIsolatedCodex();
