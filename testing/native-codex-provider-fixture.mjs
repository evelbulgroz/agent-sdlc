import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { verificationPlan } from './registered-cli-bridge-fixture.mjs';

const HOST = 'api.openai.com';
const KEY = 'offline-codex-rehearsal-only';
const SEARCH_ID = 'fixture_tool_search';
export const fixtureCredentialEnv = 'CODEX_SDLC_REHEARSAL_KEY';

function certificates(root) {
	const openssl = args => execFileSync('/usr/bin/openssl', args, { cwd: root, env: {}, stdio: 'pipe', timeout: 5000 });
	openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=SDLC Fixture CA',
		'-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem']);
	openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${HOST}`, '-keyout', 'leaf.key', '-out', 'leaf.csr']);
	fs.writeFileSync(path.join(root, 'ext'), `subjectAltName=DNS:${HOST}\nextendedKeyUsage=serverAuth\n`);
	openssl(['x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-set_serial', '1',
		'-days', '1', '-extfile', 'ext', '-out', 'leaf.pem']);
	fs.chmodSync(path.join(root, 'ca.pem'), 0o600);
	return { cert: fs.readFileSync(path.join(root, 'leaf.pem')), key: fs.readFileSync(path.join(root, 'leaf.key')) };
}

async function requestJson(request) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		assert.ok(bytes <= 524_288, 'fixture request exceeds its byte limit');
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sse(response, turn, model, item) {
	const id = `resp_${turn}`;
	const base = { id, object: 'response', model, output: [], status: 'in_progress' };
	const search = item.type === 'tool_search_call';
	const call = item.type === 'function_call';
	const added = call ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [], status: 'in_progress' };
	const delta = search ? null : call ? { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: item.arguments } :
		{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text };
	const frames = [
		{ type: 'response.created', response: base },
		...(search ? [] : [{ type: 'response.output_item.added', output_index: 0, item: added }, delta]),
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response: { ...base, status: 'completed', output: [item],
			usage: { input_tokens: 120, input_tokens_details: { cached_tokens: 20 },
				output_tokens: 20, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 140 } } },
	];
	response.writeHead(200, { 'content-type': 'text/event-stream' }).end(frames.map((frame, sequence_number) =>
		`event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number })}\n\n`).join(''));
}

function toolName(input, name) {
	const tools = [...(input.tools ?? []),
		...input.input.filter(item => item.type === 'tool_search_output' && item.call_id === SEARCH_ID &&
			item.execution === 'client' && item.status === 'completed').flatMap(item => item.tools)];
	const [namespace, ...others] = tools.filter(tool => tool.type === 'namespace' && tool.name === 'mcp__fixture');
	assert.ok(namespace && others.length === 0, `exact MCP namespace is unavailable; offered ${tools.map(tool =>
		`${tool.type}:${tool.name ?? ''}(${tool.tools?.map(member => member.name).join(',') ?? ''})`).join(', ')}`);
	assert.equal(namespace.tools.filter(tool => tool.type === 'function' && tool.name === name).length, 1,
		`exact MCP tool ${name} is unavailable`);
	return { namespace: namespace.name, name };
}

function findToolResult(input, id, key) {
	const result = input.input.find(item => item.type === 'function_call_output' && item.call_id === id);
	assert.ok(result, `missing MCP result ${id}`);
	const visit = (value, depth) => {
		if (!depth || value == null) return undefined;
		if (typeof value === 'string') {
			try { return visit(JSON.parse(value), depth - 1); } catch { return undefined; }
		}
		if (Object.hasOwn(value, key)) return value;
		for (const nested of Object.values(value)) {
			const match = visit(nested, depth - 1);
			if (match !== undefined) return match;
		}
		return undefined;
	};
	const found = visit(result.output, 8);
	assert.ok(found, `MCP result ${id} did not contain ${key}`);
	return found;
}

export async function nativeCodexFixtureProvider(t, root, model, { file, testFile, testSource }) {
	const previousCredential = process.env[fixtureCredentialEnv];
	assert.equal(previousCredential, undefined, 'the rehearsal must not inherit a credential');
	process.env[fixtureCredentialEnv] = KEY;
	let turns = 0;
	let dials = 0;
	let problem;
	const mcp = [];
	const start = channel('http.server.request.start');
	const observeMcp = ({ request, response }) => {
		if (request.url !== '/mcp' || mcp.length >= 12) return;
		let head = '';
		request.on('data', chunk => { if (head.length < 4096) head += chunk.toString('utf8').slice(0, 4096 - head.length); });
		response.on('finish', () => mcp.push([request.method, /"method"\s*:\s*"([\w/]+)"/u.exec(head)?.[1], response.statusCode]));
	};
	start.subscribe(observeMcp);
	const server = createServer(certificates(root), async (req, res) => {
		try {
			assert.equal(req.method, 'POST');
			assert.equal(req.url, '/v1/responses');
			assert.equal(req.socket.servername, HOST);
			assert.equal(req.headers.authorization, `Bearer ${KEY}`);
			const input = await requestJson(req);
			assert.equal(input.model, model);
			assert.equal(input.stream, true);
			const turn = ++turns;
			const call = (name, args) => ({ type: 'function_call', id: `fc_${turn}`, call_id: `call_${turn - 1}`,
				...toolName(input, name), arguments: JSON.stringify(args), status: 'completed' });
			let item;
			if (turn === 1) {
				assert.equal(input.tools?.filter(tool => tool.type === 'tool_search' && tool.execution === 'client').length, 1,
					'native Codex did not offer client-side MCP tool discovery');
				item = { type: 'tool_search_call', call_id: SEARCH_ID, execution: 'client',
					arguments: { query: 'mcp__fixture propose_edit run_check', limit: 8 } };
			} else if (turn === 2) {
				const text = input.input.flatMap(entry => entry.content ?? []).find(part => part.text?.includes('Initial candidate revision:'))?.text;
				assert.ok(text, 'the approved brief is missing');
				const [, initial, content] = /Initial candidate revision: (.+)\n(.+)$/u.exec(text);
				const revision = JSON.parse(initial);
				assert.deepEqual(JSON.parse(content).specification.verificationPlan, verificationPlan);
				item = call('propose_edit', { expectedRevision: revision, path: file, expectedBlob: null,
					content: 'export const graphCandidate = true;\n' });
			} else if (turn === 3) {
				const { proposed } = findToolResult(input, 'call_1', 'proposed');
				assert.equal(proposed.sequence, 1);
				item = call('propose_edit', { expectedRevision: proposed, path: testFile, expectedBlob: null, content: testSource });
			} else if (turn === 4) {
				const { proposed } = findToolResult(input, 'call_2', 'proposed');
				assert.equal(proposed.sequence, 2);
				item = call('run_check', { checkId: 'unit', expectedRevision: proposed });
			} else {
				assert.equal(turn, 5, 'unexpected additional fixture turn');
				const check = findToolResult(input, 'call_3', 'exitCode');
				assert.equal(check.exitCode, 0);
				assert.match(check.output, /task value/);
				item = { type: 'message', id: 'msg_5', role: 'assistant', status: 'completed', content: [
					{ type: 'output_text', annotations: [], text: '{"kind":"complete","summary":"Updated the checked fixture."}' },
				] };
			}
			sse(res, turn, model, item);
		} catch (error) {
			problem ??= error;
			res.writeHead(400).end();
		}
	});
	server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const port = server.address().port;
	const dial = net.createConnection;
	// The production CONNECT relay still authorizes the target. Only its test transport goes to this TLS server.
	net.createConnection = (...args) => {
		const [options] = args;
		if (options?.host === HOST && options.port === 443) {
			dials++;
			return dial({ host: '127.0.0.1', port });
		}
		const host = typeof options === 'object' ? options.host : args[1];
		assert.ok(options?.path || host === '127.0.0.1' || host === '::1', 'non-fixture network dial denied');
		return dial(...args);
	};
	syncBuiltinESMExports();
	t.after(async () => {
		start.unsubscribe(observeMcp);
		net.createConnection = dial;
		syncBuiltinESMExports();
		delete process.env[fixtureCredentialEnv];
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
	});
	return {
		ca: path.join(root, 'ca.pem'),
		diagnostics() { return { turns, dials, mcp, problem: problem?.message }; },
		assertPassed() {
			if (problem) throw problem;
			assert.equal(turns, 5);
			assert.ok(dials > 0);
		},
	};
}
