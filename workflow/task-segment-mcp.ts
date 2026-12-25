import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { SdlcError } from '../policy/errors.ts';
import { PACKET_MAX_BYTES } from '../policy/review-input-budget.ts';
import { pinnedCandidateToolArguments } from './pinned-candidate-tools.ts';
import { pinnedCheckArguments } from './pinned-named-check.ts';

const MAX_BODY = 6 * PACKET_MAX_BYTES + 8192;
const protocols = ['2025-03-26', '2025-06-18', '2025-11-25'];
const object = z.record(z.string(), z.unknown());
const rpc = z.strictObject({
	jsonrpc: z.literal('2.0'), id: z.union([z.string().max(128), z.number().int()]).optional(),
	method: z.string().max(128), params: object.optional(),
});
const names = ['list_paths', 'read_file', 'propose_edit', 'run_check'] as const;
const call = z.strictObject({ name: z.enum(names), arguments: object, _meta: object.optional() });
const descriptions = {
	list_paths: 'List a page of approved paths at the expected candidate revision.',
	read_file: 'Read bounded UTF-8 bytes and the blob ID at the expected candidate revision.',
	propose_edit: 'Publish exact replacement text if the candidate revision and blob preimage still match.',
	run_check: 'Run an approved check ID against the expected candidate revision.',
};
const argumentsByTool = { ...pinnedCandidateToolArguments, run_check: pinnedCheckArguments };
const tools = names.map(name => ({
	name, description: descriptions[name],
	inputSchema: z.toJSONSchema(argumentsByTool[name], { target: 'draft-07', io: 'input' }),
}));

function send(response: ServerResponse, status: number, body?: unknown) {
	response.writeHead(status, { Connection: 'close', 'Cache-Control': 'no-store',
		...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) });
	response.end(body === undefined ? undefined : JSON.stringify(body));
}

async function decode(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	let count = 0;
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		count += chunk.length;
		if (count > MAX_BODY) throw new RangeError('Request too large');
		chunks.push(chunk);
	}
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function openTaskSegmentMcp() {
	const token = randomBytes(32).toString('base64url');
	const expectedAuth = Buffer.from(`Bearer ${token}`);
	let authority = '';
	let closed = false;
	type Check = (input: unknown, signal: AbortSignal) => Promise<unknown>;
	let active: { remaining: number; invoke(input: unknown): unknown; signal: AbortSignal; isLive(): boolean; check?: Check } | undefined;
	const shutdown = new AbortController();
	const handle = async (request: IncomingMessage, response: ServerResponse) => {
		if (request.url !== '/mcp' || request.headers.host !== authority) return send(response, 404);
		if (request.headers.origin !== undefined) return send(response, 403);
		const supplied = Buffer.from(request.headers.authorization ?? '');
		const connected = () => {
			try { return !closed && active && !active.signal.aborted && active.isLive(); }
			catch { return false; }
		};
		if (supplied.length !== expectedAuth.length || !timingSafeEqual(supplied, expectedAuth) || !connected()) return send(response, 401);
		if (request.method !== 'POST') {
			response.setHeader('Allow', 'POST');
			return send(response, 405);
		}
		if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return send(response, 415);
		let raw: unknown;
		try {
			if (Number(request.headers['content-length']) > MAX_BODY) throw new RangeError();
			raw = await decode(request);
		} catch (error) { return send(response, error instanceof RangeError ? 413 : 400); }
		if (!connected() || !active) return send(response, 401);
		const parsed = rpc.safeParse(raw);
		if (!parsed.success) return send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
		const { id, method, params } = parsed.data;
		if (id === undefined) return send(response, method === 'notifications/initialized' ? 202 : 400);
		const respond = (result: unknown) => send(response, 200, { jsonrpc: '2.0', id, result });
		if (method === 'initialize') {
			const requested = params?.protocolVersion;
			return respond({ protocolVersion: typeof requested === 'string' && protocols.includes(requested) ? requested : protocols[0],
				capabilities: { tools: {} }, serverInfo: { name: 'agent-sdlc-candidate', version: '1.0.0' } });
		}
		if (method === 'ping') return respond({});
		if (method === 'tools/list') return respond({ tools: active.check ? tools : tools.filter(tool => tool.name !== 'run_check') });
		if (method !== 'tools/call') return send(response, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
		const reply = (value: unknown, isError: boolean) => respond({
			content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError } : {}),
		});
		if (!active.remaining) return reply({ code: 'CALL_LIMIT' }, true);
		active.remaining -= 1;
		const action = call.safeParse(params);
		if (!action.success) return reply({ code: 'INVALID_INPUT' }, true);
		const { name } = action.data;
		const args = argumentsByTool[name].safeParse(action.data.arguments);
		if (!args.success) return reply({ code: 'INVALID_INPUT' }, true);
		let result: unknown;
		try {
			if (name === 'run_check') {
				if (!active.check) return reply({ code: 'INVALID_INPUT' }, true);
				const detached = new AbortController();
				const cancel = () => detached.abort();
				response.once('close', cancel);
				try {
					result = await active.check(args.data, AbortSignal.any([active.signal, shutdown.signal, detached.signal]));
				} finally { response.off('close', cancel); }
			} else result = active.invoke({ ...args.data, method: name });
		} catch (error) {
			if (response.destroyed) return;
			if (!connected()) return send(response, 401);
			return reply({ code: error instanceof SdlcError ? error.code : 'TOOL_UNAVAILABLE' }, true);
		}
		if (response.destroyed) return;
		if (!connected()) return send(response, 401);
		return reply(result, false);
	};
	const server = createServer({ headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000 },
		(request, response) => {
			const deadline = setTimeout(() => response.destroy(), 40_000);
			response.once('close', () => clearTimeout(deadline));
			void handle(request, response).catch(() => response.destroy());
		});
	server.maxConnections = 8;
	let closing: Promise<void> | undefined;
	const close = () => {
		closed = true;
		shutdown.abort();
		active?.signal.removeEventListener('abort', abort);
		active = undefined;
		return closing ??= new Promise<void>(resolve => {
			server.close(() => resolve());
			server.closeAllConnections();
		});
	};
	const abort = () => { void close(); };
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
	});
	const address = server.address();
	if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
		await close();
		throw new Error('MCP endpoint is not IPv4 loopback');
	}
	authority = `127.0.0.1:${address.port}`;
	const url = `http://${authority}/mcp`;
	return {
		url, close,
		connect(maxBridgeCalls: number, signal: AbortSignal, invoke: (input: unknown) => unknown, isLive: () => boolean, check?: Check) {
			signal.throwIfAborted();
			if (closed || active || !Number.isSafeInteger(maxBridgeCalls) || maxBridgeCalls <= 0) {
				throw new SdlcError('OPERATION_NOT_PERMITTED', 'MCP endpoint cannot be connected');
			}
			active = { remaining: maxBridgeCalls, invoke, signal, isLive, check };
			signal.addEventListener('abort', abort, { once: true });
			return { url, token };
		},
	};
}
