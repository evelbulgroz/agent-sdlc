import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { createPilotFixtureLease, type PilotFixtureLeaseBinding } from '../persistence/pilot-fixture-lease.ts';
import {
	FIXTURE_READ, LEGACY_FILE_LIMIT, LIST_PATHS, PAGED_READ, PILOT_FILE_LIMIT, RUN_CHECK,
	fixtureActionSchema, fixtureEditSchema, fixtureToolInstructions, fixtureTools, type PilotFixtureToolSurface,
	canonicalPilotFixturePath, validatePilotParityScope,
} from './pilot-fixture-tools.ts';
import { selectReadWindow } from './read-window.ts';
import { assertMutatedFileParses, assertWritePreservesExistingFile, writeFileTool } from './tool-mutations.ts';
import { assertToolPathContained } from './tool-path-guards.ts';

const LEGACY_BODY_LIMIT = 131_072;
// A UTF-8 byte in a JSON string can occupy up to six bytes on the wire.
const PARITY_BODY_LIMIT = 6 * PILOT_FILE_LIMIT + 8192;
const PROTOCOL_VERSION = '2025-03-26';
const REQUEST = z.strictObject({
	jsonrpc: z.literal('2.0'),
	id: z.union([z.number().int(), z.string().max(128)]).optional(),
	method: z.string().max(128),
	params: z.record(z.string(), z.unknown()).optional(),
});
const CALL = z.strictObject({
	name: z.string(),
	arguments: z.unknown(),
	_meta: z.record(z.string(), z.unknown()).optional(),
});
const CHECK_RESULT = z.strictObject({ exitCode: z.number().int().min(0).max(255), output: z.string() });

interface FixtureOptions {
	readonly worktreeDir: string;
	readonly lease: PilotFixtureLeaseBinding;
	readonly allowedPathPrefixes: readonly string[];
	readonly readablePaths: readonly string[];
	readonly authoredPaths: readonly string[];
	readonly maxToolCalls: number;
	readonly checkSnapshot?: (
		files: Readonly<Record<string, string>>, signal: AbortSignal,
	) => Promise<{ exitCode: number; output: string }>;
}

function readApprovedFile(root: string, relative: string, prefixes: readonly string[], limit: number) {
	const file = assertToolPathContained(root, relative, prefixes);
	if (fs.realpathSync(file) !== file) throw new Error('Linked fixture path');
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('Unsupported fixture file');
		const bytes = Buffer.alloc(limit + 1);
		const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
		if (size !== stat.size) throw new Error('Fixture file size changed');
		const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
		return { content, hash: createHash('sha256').update(bytes.subarray(0, size)).digest('hex') };
	} finally {
		fs.closeSync(fd);
	}
}

async function readRequest(request: IncomingMessage, limit: number): Promise<unknown> {
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		size += chunk.length;
		if (size > limit) throw new RangeError('Fixture request too large');
		chunks.push(chunk);
	}
	return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function send(response: ServerResponse, status: number, body?: unknown) {
	response.writeHead(status, body === undefined ? undefined : { 'Content-Type': 'application/json' });
	response.end(body === undefined ? undefined : JSON.stringify(body));
}

function toolResult(value: object, isError = false) {
	return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError && { isError }) };
}

/** Offline fixture only. The engine is the sole writer; this is not a live isolation boundary. */
export async function startPilotFixtureBridge(options: FixtureOptions) {
	const { maxToolCalls, checkSnapshot } = options;
	const root = fs.realpathSync(options.worktreeDir);
	if (root === path.parse(root).root || !fs.statSync(root).isDirectory() ||
		!Number.isSafeInteger(maxToolCalls) || maxToolCalls < 1) throw new Error('Invalid fixture bridge options');
	const prefixes = options.allowedPathPrefixes.map(canonicalPilotFixturePath);
	const readable = new Set(options.readablePaths.map(canonicalPilotFixturePath));
	const authored = new Set(options.authoredPaths.map(canonicalPilotFixturePath));
	const parity = checkSnapshot !== undefined;
	if (parity) validatePilotParityScope(readable, authored, prefixes);
	const limit = parity ? PILOT_FILE_LIMIT : LEGACY_FILE_LIMIT;
	const bodyLimit = parity ? PARITY_BODY_LIMIT : LEGACY_BODY_LIMIT;
	const editSchema = fixtureEditSchema(limit);
	const tools = fixtureTools(parity);
	const read = (file: string) => readApprovedFile(root, file, prefixes, limit);
	const token = randomBytes(32).toString('base64url');
	const expectedAuth = Buffer.from(`Bearer ${token}`);
	const leasePath = path.relative(root, options.lease.leaseFile);
	if (!path.isAbsolute(leasePath) && leasePath !== '..' && !leasePath.startsWith(`..${path.sep}`)) {
		throw new Error('Fixture lease must be outside the checkout');
	}
	const lease = createPilotFixtureLease(options.lease);
	let calls = 0;
	let revoked = false;
	let authority = '';
	let checkActive = false;
	const shutdown = new AbortController();

	async function call(params: unknown): Promise<Record<string, unknown>> {
		if (revoked || !lease.isOpen()) return { error: 'fixture-fenced' };
		if (calls >= maxToolCalls) return { error: 'call-limit' };
		calls += 1;
		const input = CALL.parse(params);
		if (checkActive) return { error: 'check-active' };
		if (parity && input.name === 'list_paths') {
			LIST_PATHS.parse(input.arguments);
			const { result, candidateRevision } = lease.readCandidate(() => [...readable].sort());
			return { paths: result, candidateRevision };
		}
		if (checkSnapshot && input.name === 'run_check') {
			const { candidateRevision } = RUN_CHECK.parse(input.arguments);
			if (candidateRevision !== lease.revision()) return { error: 'stale-revision' };
			const snapshot = lease.readCandidate(() => Object.freeze(Object.fromEntries(
				[...authored].map((file) => [file, read(file).content]),
			)));
			if (snapshot.candidateRevision !== candidateRevision) return { error: 'stale-revision' };
			checkActive = true;
			const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(120_000)]);
			let decline: () => void = () => {};
			try {
				const canceled = new Promise<null>((resolve) => {
					decline = () => resolve(null);
					signal.addEventListener('abort', decline, { once: true });
				});
				const check = Promise.resolve().then(() => checkSnapshot(snapshot.result, signal))
					.finally(() => { checkActive = false; });
				const result = await Promise.race([check, canceled]);
				if (signal.aborted || revoked || !lease.isOpen()) return { error: 'check-canceled' };
				if (candidateRevision !== lease.revision()) return { error: 'stale-revision' };
				const { exitCode, output } = CHECK_RESULT.parse(result);
				return { exitCode, output: output.slice(-4096), candidateRevision };
			} catch {
				return { error: 'check-failed' };
			} finally {
				signal.removeEventListener('abort', decline);
			}
		}
		if (input.name === 'read_file') {
			const args = parity ? PAGED_READ.parse(input.arguments) : FIXTURE_READ.parse(input.arguments);
			if (!readable.has(args.path)) return { error: 'path-not-approved' };
			const { result, candidateRevision } = lease.readCandidate(() => read(args.path));
			if (!parity) return { ...result, candidateRevision };
			return { ...selectReadWindow(result.content, args), hash: result.hash, candidateRevision };
		}
		if (input.name !== 'propose_edit') return { error: 'unknown-tool' };
		const edit = editSchema.parse(input.arguments);
		if (!authored.has(edit.path) || !readable.has(edit.path)) {
			return { error: 'path-not-approved' };
		}
		if (edit.candidateRevision !== lease.revision()) return { error: 'stale-revision' };
		if (Buffer.byteLength(edit.change.content) > limit) return { error: 'file-too-large' };
		const current = read(edit.path);
		if (current.hash !== edit.expectedFileHash) return { error: 'stale-file' };
		assertWritePreservesExistingFile(edit.path, current.content, edit.change.content);
		assertMutatedFileParses(edit.path, edit.change.content);
		const { result, candidateRevision } = lease.applyEdit(edit.candidateRevision, () => {
			const { hash } = writeFileTool({ path: edit.path, content: edit.change.content }, {
				worktreeDir: root, allowedPathPrefixes: prefixes,
			});
			const file = fs.openSync(path.join(root, edit.path), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			try {
				fs.fsyncSync(file);
			} finally {
				fs.closeSync(file);
			}
			return hash;
		});
		return { hash: result, candidateRevision };
	}

	async function guardedCall(params: unknown) {
		try {
			return await call(params);
		} catch {
			return { error: 'invalid-tool-input-or-file' };
		}
	}

	function authorized(request: IncomingMessage): boolean {
		const supplied = Buffer.from(request.headers.authorization ?? '');
		return !revoked && supplied.length === expectedAuth.length && timingSafeEqual(supplied, expectedAuth) && lease.isOpen();
	}

	async function handle(request: IncomingMessage, response: ServerResponse) {
		if (request.url !== '/mcp' || request.headers.host !== authority) return send(response, 404);
		if (request.headers.origin !== undefined) return send(response, 403);
		if (!authorized(request)) return send(response, 401);
		if (request.method !== 'POST') {
			response.setHeader('Allow', 'POST');
			return send(response, 405);
		}
		if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
			return send(response, 415);
		}
		let body: unknown;
		try {
			if (Number(request.headers['content-length']) > bodyLimit) throw new RangeError();
			body = await readRequest(request, bodyLimit);
		} catch (error) {
			response.setHeader('Connection', 'close');
			return send(response, error instanceof RangeError ? 413 : 400);
		}
		if (!authorized(request)) return send(response, 401);
		const parsed = REQUEST.safeParse(body);
		if (!parsed.success) return send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
		const { id, method, params } = parsed.data;
		if (id === undefined) return send(response, method === 'notifications/initialized' ? 202 : 400);
		const envelope = { jsonrpc: '2.0', id };
		if (method === 'initialize') {
			return send(response, 200, { ...envelope, result: {
				protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} },
				serverInfo: { name: 'agent-sdlc-offline-fixture', version: '0.1.0' },
			} });
		}
		if (method === 'tools/list') return send(response, 200, { ...envelope, result: { tools } });
		if (method !== 'tools/call') {
			return send(response, 200, { ...envelope, error: { code: -32601, message: 'Method not found' } });
		}
		const value = await guardedCall(params);
		if (!authorized(request)) return send(response, 401);
		const result = typeof value.error === 'string' ? toolResult({ reason: value.error }, true) : toolResult(value);
		return send(response, 200, { ...envelope, result });
	}

	const server = createServer({ headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000 },
		(request, response) => void handle(request, response).catch(() => response.destroy()));
	server.maxConnections = 8;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				resolve();
			});
		});
	} catch (error) {
		lease.close();
		throw error;
	}
	const address = server.address();
	if (!address || typeof address === 'string') {
		server.close();
		lease.close();
		throw new Error('Fixture listener address unavailable');
	}
	authority = `127.0.0.1:${address.port}`;
	let closing: Promise<void> | undefined;
	let receipt: ReturnType<typeof lease.fence> | undefined;
	function revokeAndDrain() {
		// Recheck auth after asynchronous body reads; edits themselves never yield.
		revoked = true;
		shutdown.abort();
		receipt ??= lease.fence();
		return receipt;
	}
	const toolSurface: PilotFixtureToolSurface | undefined = parity ? {
		worktreeDir: options.worktreeDir,
		instructions: fixtureToolInstructions,
		schema: fixtureActionSchema(),
		call: (name, args) => guardedCall({ name, arguments: args }),
	} : undefined;
	return {
		url: `http://${authority}/mcp`,
		token,
		toolSurface,
		revokeAndDrain,
		close() {
			closing ??= (async () => {
				try {
					revokeAndDrain();
				} finally {
					try {
						await new Promise<void>((resolve, reject) => {
							server.close((error) => error ? reject(error) : resolve());
							server.closeAllConnections();
						});
					} finally {
						lease.close();
					}
				}
			})();
			return closing;
		},
	};
}
