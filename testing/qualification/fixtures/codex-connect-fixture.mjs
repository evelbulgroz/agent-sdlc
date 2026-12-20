import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const digest = value => createHash('sha256').update(value).digest('hex');
export async function makeConnectFixture(stateRoot, governorRoot, responseExchanges) {
	assert.ok(Number.isSafeInteger(responseExchanges) && responseExchanges > 0);
	const maxTunnels = 1 + responseExchanges;
	const root = fs.mkdtempSync(path.join(stateRoot, 'tls-'));
	const ca = path.join(root, 'ca.crt');
	const caKey = path.join(root, 'ca.key');
	const key = path.join(root, 'leaf.key');
	const cert = path.join(root, 'leaf.crt');
	const csr = path.join(root, 'leaf.csr');
	const ext = path.join(root, 'extensions');
	const relayModule = path.join(governorRoot, 'adapters', 'pilot-connect-relay.ts');
	const transportModule = path.join(governorRoot, 'adapters', 'pilot-codex-transport.ts');
	const sandboxModule = path.join(governorRoot, 'adapters', 'pilot-smoke-sandbox.ts');
	const { PILOT_CONNECT_VENDOR: vendor } = await import(pathToFileURL(relayModule).href);
	const { prepareAdmittedCodexTransport } = await import(pathToFileURL(transportModule).href);
	const { smokeSandboxConfigHash } = await import(pathToFileURL(sandboxModule).href);
	const { taskSandboxConfigHash } = await import(
		pathToFileURL(path.join(governorRoot, 'adapters', 'pilot-task-sandbox.ts')).href
	);
	const openssl = args => execFileSync('/usr/bin/openssl', args, { env: {}, stdio: 'pipe', timeout: 5000 });
	openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj',
		'/CN=Offline Pilot Fixture CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', caKey, '-out', ca]);
	openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj',
		`/CN=${vendor.host}`, '-keyout', key, '-out', csr]);
	fs.writeFileSync(ext, `basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:${vendor.host}\nextendedKeyUsage=serverAuth\n`);
	openssl(['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-set_serial', '1',
		'-days', '1', '-extfile', ext, '-out', cert]);
	fs.unlinkSync(caKey);
	const tls = { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
	fs.unlinkSync(key);
	const identityHash = digest(JSON.stringify([
		maxTunnels, digest(fs.readFileSync(relayModule)), digest(fs.readFileSync(transportModule)),
		digest(fs.readFileSync(ca)), digest(tls.cert),
		digest(fs.readFileSync(fileURLToPath(import.meta.url))),
	]));
	return {
		ca, tls, identityHash, vendor,
		taskConfigHash({ binaryHash, hostHash, version }) {
			return taskSandboxConfigHash({
				binaryHash, companionHash: hostHash, version, caHash: digest(fs.readFileSync(ca)),
			});
		},
		smokeConfigHash({ binaryHash, hostHash, version }) {
			return digest(JSON.stringify([identityHash, smokeSandboxConfigHash({
				binaryHash, companionHash: hostHash, version, caHash: digest(fs.readFileSync(ca)),
			})]));
		},
		async start({ stateDir, fixtureUrl, signal, ledger, scopeId, attemptId }) {
			const upstream = new URL(fixtureUrl);
			assert.equal(upstream.protocol, 'https:');
			assert.equal(upstream.hostname, '127.0.0.1');
			let opened = 0;
			const endpoint = await prepareAdmittedCodexTransport({
				stateDir, signal, maxTunnels, idleTimeoutMs: 10_000, ledger, scopeId, attemptId,
				env: { CODEX_API_KEY: 'synthetic-only', OPENAI_API_KEY: 'synthetic-parent-only' },
				dialFixture(host, port) {
					assert.deepEqual({ host, port }, vendor);
					opened++;
					return createConnection(Number(upstream.port), '127.0.0.1');
				},
			});
			return { ...endpoint, openedTunnels: () => opened };
		},
	};
}
