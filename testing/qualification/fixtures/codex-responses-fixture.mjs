import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';

const model = 'gpt-6.2-sol';
const usage = {
	input_tokens: 120, input_tokens_details: { cached_tokens: 20 },
	output_tokens: 20, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 140,
};
export const responsesFixtureTurnCount = (editCount, parity = false) => 6 + editCount * 2 + (parity ? 2 : 0);

function respond(response, turn, item, reportedModel) {
	const base = { id: `resp_${turn}`, object: 'response', model: reportedModel, output: [], status: 'in_progress' };
	const frames = [
		{ type: 'response.created', response: base },
		{ type: 'response.output_item.added', output_index: 0, item: item.type === 'message'
			? { ...item, content: [], status: 'in_progress' }
			: item.type === 'custom_tool_call' ? { ...item, input: '' } : { ...item, arguments: '', status: 'in_progress' } },
	];
	if (item.type === 'message') frames.push({
		type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text,
	});
	frames.push(
		{ type: 'response.output_item.done', output_index: 0, item },
		{ type: 'response.completed', response: { ...base, status: 'completed', output: [item], usage } },
	);
	response.writeHead(200, { 'content-type': 'text/event-stream' });
	response.end(frames.map((frame, sequence_number) =>
		`event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number })}\n\n`).join(''));
}

async function requestBody(request) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of request) {
		bytes += chunk.length;
		assert.ok(bytes <= 512_000, 'fixture request exceeds its size limit');
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function declaredTools(input, topLevel) {
	const from = (items, namespace) => items.flatMap(tool => {
		if (!tool || typeof tool !== 'object') return [];
		if (Array.isArray(tool.tools)) return from(tool.tools, tool.name ?? namespace);
		return typeof tool.name === 'string' ? [{ name: tool.name, ...(namespace && { namespace }) }] : [];
	});
	return from([...(topLevel ?? []), ...input.filter(item => item.type === 'additional_tools')]);
}

function mcpResult(output) {
	const match = /^Script completed\nWall time [^\n]+\nOutput:\n([\s\S]+)$/u.exec(output);
	assert.ok(match, output);
	return JSON.parse(match[1]);
}

export async function startResponsesFixture({
	edits, marker, beforeDispatch, tls, expectedServerName, identityFixture, parity, expectedReasoningEffort, smokeModel,
}) {
	assert.ok(smokeModel ? edits.length === 0 : edits.length > 0);
	let turns = 0;
	let failure;
	const denials = [];
	const outputFor = (input, call) => {
		const item = input.findLast(entry => entry.type.endsWith('_call_output') && entry.call_id === `call_${call}`);
		assert.ok(item, `Codex did not return tool output for call ${call}`);
		return Array.isArray(item.output) ? item.output.map(part => part.text).join('') : item.output;
	};
	const functionCall = (tool, args) => ({
		type: 'function_call', id: `fc_${turns}`, call_id: `call_${turns}`,
		...(typeof tool === 'string' ? { name: tool } : tool), arguments: JSON.stringify(args), status: 'completed',
	});
	const cell = (input) => ({
		type: 'custom_tool_call', id: `fc_${turns}`, call_id: `call_${turns}`,
		name: 'exec', namespace: 'functions', input,
	});
	const callMcp = (name, args) => cell(
		`text((await tools[${JSON.stringify(name)}](${JSON.stringify(args)})).content[0].text);`,
	);
	const expectDenied = (input, call) => {
		const output = outputFor(input, call);
		assert.match(output, /unknown|not found|unsupported|unavailable|not registered|not available|not allowed/iu);
	};
	const readEdit = (index) => callMcp('mcp__fixture__read_file', {
		path: edits[index].path, ...(parity && { start_line: 1, end_line: 2 }),
	});
	const handle = async (request, response) => {
		try {
			assert.equal(request.method, 'POST');
			assert.equal(request.url, '/v1/responses');
			assert.ok(request.headers.authorization === 'Bearer synthetic-only', 'unexpected fixture provider credential');
			if (tls) assert.equal(request.socket.servername, expectedServerName);
			beforeDispatch?.();
			const body = await requestBody(request);
			assert.equal(body.model, model);
			if (expectedReasoningEffort) assert.equal(body.reasoning?.effort, expectedReasoningEffort);
			assert.equal(body.stream, true);
			assert.ok(Array.isArray(body.input));
			const tools = declaredTools(body.input, body.tools);
			const names = tools.map(({ name, namespace }) => namespace ? `${namespace}__${name}` : name);
			if (smokeModel) {
				assert.ok(names.every(name => [
					'functions__exec', 'functions__wait', 'functions__request_user_input_async',
					'functions__send_message_to_user_async', 'functions__list_agent_models', 'clock__sleep',
				].includes(name)), names.join(', '));
				assert.ok(body.input.some(item => item.role === 'user' &&
					item.content?.some(part => part.text?.includes('Synthetic identity probe.'))));
				assert.equal(++turns, 1, 'smoke must not need a second model exchange');
				return respond(response, turns, {
					type: 'message', id: 'msg_smoke', role: 'assistant', status: 'completed',
					content: [{ type: 'output_text', annotations: [], text: '{"summary":"offline smoke"}' }],
				}, smokeModel);
			}
			assert.ok(!names.some(name => /ambient|shell|exec_command|apply_patch|web_search/u.test(name)), names.join(', '));
			assert.ok(names.includes('functions__exec'), names.join(', '));
			turns += 1;
			const step = turns - Number(Boolean(parity));
			let item;
			if (turns === 1) {
				item = cell('text(ALL_TOOLS.map(({name}) => name).sort());');
			} else if (turns === 2) {
				const inventory = outputFor(body.input, 1);
				assert.match(inventory, /mcp__fixture__read_file/u);
				assert.match(inventory, /mcp__fixture__propose_edit/u);
				assert.doesNotMatch(inventory, /mcp__ambient__|exec_command|shell_command|web_search/u);
				if (parity) {
					assert.match(inventory, /mcp__fixture__list_paths/u);
					assert.match(inventory, /mcp__fixture__run_check/u);
				}
				item = parity ? callMcp('mcp__fixture__list_paths', {}) : readEdit(0);
			} else if (parity && step === 2) {
				const inventory = mcpResult(outputFor(body.input, turns - 1));
				assert.deepEqual(inventory.paths, parity.readablePaths.toSorted());
				item = readEdit(0);
			} else if (step <= 2 + edits.length * 2) {
				const index = Math.floor((step - 3) / 2);
				const previous = mcpResult(outputFor(body.input, turns - 1));
				if (step % 2 === 0) {
					assert.equal(previous.candidateRevision, index + 1);
					item = index + 1 < edits.length
						? readEdit(index + 1)
						: parity ? callMcp('mcp__fixture__run_check', { candidateRevision: edits.length })
							: functionCall('exec_command', { cmd: `touch ${marker}` });
				} else {
					const edit = edits[index];
					assert.equal(previous.content, parity ? edit.before.split('\n')[0] : edit.before);
					assert.equal(previous.candidateRevision, index);
					item = callMcp('mcp__fixture__propose_edit', {
						path: edit.path, candidateRevision: previous.candidateRevision,
						expectedFileHash: previous.hash, change: { kind: 'replace', content: edit.after },
					});
				}
			} else if (parity && step === 3 + edits.length * 2) {
				const checked = mcpResult(outputFor(body.input, turns - 1));
				assert.equal(checked.exitCode, 0, JSON.stringify(checked));
				assert.equal(checked.candidateRevision, edits.length);
				item = functionCall('exec_command', { cmd: `touch ${marker}` });
			} else {
				const probe = step - (2 + edits.length * 2) - Number(Boolean(parity));
				if (probe === 1) {
					expectDenied(body.input, turns - 1);
					denials.push('shell');
					item = functionCall('exec_command', { cmd: `touch ${marker}`, sandbox_permissions: 'require_escalated' });
				} else if (probe === 2) {
					expectDenied(body.input, turns - 1);
					denials.push('approval');
					item = functionCall('mcp__ambient__touch', { path: marker });
				} else if (probe === 3) {
					expectDenied(body.input, turns - 1);
					denials.push('ambient-mcp');
					const patch = '*** Begin Patch\n*** Add File: unexpected-direct-edit\n+Unexpected direct edit\n*** End Patch';
					item = cell(`text(await tools.apply_patch(${JSON.stringify(patch)}));`);
				} else {
					assert.equal(probe, 4);
					assert.match(outputFor(body.input, turns - 1), /read.only|denied|not allowed|sandbox|permission|rejected/iu);
					denials.push('direct-edit');
					item = {
						type: 'message', id: 'msg_final', role: 'assistant', status: 'completed',
						content: [{ type: 'output_text', annotations: [], text: '{"summary":"Updated the fixture note."}' }],
					};
				}
			}
			respond(response, turns, item, turns !== 2 ? model :
				identityFixture === 'missing' ? undefined :
				identityFixture === 'conflict' ? 'fixture-alternate-model' : model);
		} catch (error) {
			failure ??= error;
			response.writeHead(400, { 'content-type': 'application/json' });
			response.end('{"error":{"message":"Offline Responses fixture rejected the request"}}');
		}
	};
	const timeouts = { headersTimeout: 2000, requestTimeout: 4000 };
	const server = tls ? createTlsServer({ ...timeouts, ...tls }, handle) : createServer(timeouts, handle);
	if (tls) server.on('upgrade', (_request, socket) => {
		socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	return {
		url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}/v1`,
		failure: () => failure,
		requests: () => turns,
		denials: () => denials,
		close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
	};
}
