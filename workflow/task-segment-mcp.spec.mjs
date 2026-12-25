import assert from 'node:assert/strict';
import test from 'node:test';
import { openTaskSegmentMcp } from './task-segment-mcp.ts';

test('loopback MCP rejects malformed and oversized bodies without dispatching tools', async t => {
	const endpoint = await openTaskSegmentMcp();
	t.after(endpoint.close);
	const controller = new AbortController();
	const { url, token } = endpoint.connect(1, controller.signal, () => assert.fail('unexpected dispatch'), () => true);
	const post = body => fetch(url, {
		method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body,
	});
	assert.equal((await post('')).status, 400);
	assert.equal((await post('null')).status, 400);
	assert.equal((await post('x'.repeat(410_000))).status, 413);
	const init = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }));
	assert.equal((await init.json()).result.protocolVersion, '2025-11-25');
	const list = await post(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
	assert.equal((await list.json()).result.tools.some(tool => tool.name === 'run_check'), false);
	controller.abort();
	await endpoint.close();
	assert.throws(() => endpoint.connect(1, new AbortController().signal, () => {}, () => true), { code: 'OPERATION_NOT_PERMITTED' });
	await assert.rejects(post('{}'));
});
