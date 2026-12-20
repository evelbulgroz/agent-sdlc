import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startPilotFixtureBridge } from '../../../execution/pilot-fixture-bridge.ts';
import { verifyPilotFixtureCompletion } from '../../../execution/pilot-fixture-acceptance.ts';
import { PilotAuthorReceiptSchema } from '../../../review/pilot-author-lineage.ts';

export async function loadGovernorPilot(root) {
	const fromSource = (file) => import(pathToFileURL(path.join(root, file)).href);
	const [ledger, execute, supervisor, cgroup] = await Promise.all([
		fromSource('ledger/ledger.ts'), fromSource('governor/pilot-codex.ts'),
		fromSource('governor/pilot-launch-supervisor.ts'), fromSource('governor/pilot-cgroup.ts'),
	]);
	return { ...ledger, ...execute, ...supervisor, ...cgroup };
}

export function bridgeBinding(root, { scopeId, attemptId }) {
	assert.match(scopeId, /^[-\w]+$/);
	assert.match(attemptId, /^[-\w]+$/);
	return { leaseFile: path.join(root, `${scopeId}-${attemptId}.sqlite`), attemptId };
}

export function segmentFixture() {
	return {
		prompt: 'Synthetic task: update the authorized fixture note.',
		structuredOutputSchema: { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] },
		signal: AbortSignal.timeout(20_000),
	};
}

export const notePath = 'src/note.txt';
export const testPath = 'src/note.test.mjs';
export const acceptanceCriteria = [
	'AC-01: Notes show the new text. Given the updated note. Then the text is readable. Cases: AC-01.1: content matches; AC-01.2: newline is preserved.',
];

const fakeCli = `
	import assert from 'node:assert/strict';
	import fs from 'node:fs';
	const { FIXTURE_URL, FIXTURE_TOKEN } = process.env;
	assert.deepEqual(Object.keys(process.env).sort(), ['FIXTURE_TOKEN', 'FIXTURE_URL']);
	async function tool(name, args) {
		const response = await fetch(FIXTURE_URL, {
			method: 'POST',
			headers: { authorization: 'Bearer ' + FIXTURE_TOKEN, 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
			signal: AbortSignal.timeout(3000),
		});
		assert.equal(response.status, 200);
		const { result } = await response.json();
		assert.notEqual(result.isError, true);
		return JSON.parse(result.content[0].text);
	}
	const path = ${JSON.stringify(notePath)};
	const { candidateRevision, hash } = await tool('read_file', { path });
	const receipt = await tool('propose_edit', {
		path, candidateRevision, expectedFileHash: hash, change: { kind: 'replace', content: 'updated\\n' },
	});
	assert.equal(receipt.candidateRevision, 1);
	if (process.argv[2] === 'complete') {
		fs.writeFileSync(process.argv[1], JSON.stringify({ summary: 'Every obligated test passes.' }), { flag: 'wx' });
		console.log(JSON.stringify({ type: 'turn.started' }));
		console.log(JSON.stringify({ type: 'turn.completed', usage: {
			input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 0,
		} }));
	} else {
		fs.writeFileSync(process.argv[1], 'bridge edit acknowledged', { flag: 'wx' });
		setInterval(() => {}, 1000);
	}
`;

async function runOwner() {
	const { governorRoot, stateRoot, delegatedRoot, artifactRoot, worktreeDir, execution, complete, priceUsage } = JSON.parse(await text(process.stdin));
	const governor = await loadGovernorPilot(governorRoot);
	const ledger = governor.ModelUsageLedger.forPilot({ stateRoot });
	let bridge;
	try {
		const result = await governor.executePilotCodex({
			...execution, ledger, segment: segmentFixture(),
			estimate: ({ usage }) => priceUsage ? usage.inputTokens + usage.outputTokens : undefined,
			async prepare(binding) {
				bridge = await startPilotFixtureBridge({
					worktreeDir, allowedPathPrefixes: ['src'], readablePaths: [notePath], authoredPaths: [notePath],
					lease: bridgeBinding(stateRoot, binding), maxToolCalls: 2,
				});
				return governor.preparePilotLaunch({
					delegatedRoot, artifactRoot, cleanupTimeoutMs: 1000,
					fenceBridge: async () => bridge.revokeAndDrain().evidenceHash,
					sandboxCommand(args) {
						const outputFlag = args.indexOf('--output-last-message');
						assert.ok(outputFlag >= 0);
						const output = args[outputFlag + 1];
						const marker = complete ? output : path.join(path.dirname(output), 'fixture-ready');
						return {
							executable: process.execPath,
							args: ['--input-type=module', '--eval', fakeCli, marker, ...(complete ? ['complete'] : [])],
							env: { FIXTURE_URL: bridge.url, FIXTURE_TOKEN: bridge.token },
						};
					},
				});
			},
		});
		if (!complete) throw new Error('The rehearsal owner was expected to be interrupted before returning');
		assert.equal(result.status, 'finished');
		assert.equal(result.result.status, 'succeeded');
		assert.equal(result.result.quiescence, 'verified');
		assert.equal(result.author.canonicalVendor, 'openai');
		assert.equal(result.author.scopeId, execution.scopeId);
		assert.equal(result.author.attemptId, result.attemptId);
		assert.equal(result.author.operationId, execution.admission.operationId);
		assert.equal(result.author.inputHash, execution.admission.inputHash);
		PilotAuthorReceiptSchema.parse({ ...result.author, roleId: 'implementer' });
		const validation = verifyPilotFixtureCompletion({
			proposal: result.result.output,
			fence: bridge.revokeAndDrain(),
			attemptId: result.attemptId,
			task: {
				worktreeDir, runId: execution.admission.runId, taskId: 'fixture-edit',
				authoredPaths: [notePath], authoredTestPaths: [testPath], allowedPathPrefixes: ['src'], acceptanceCriteria,
				acceptanceEvidenceCommand: [process.execPath, '--test', '--test-reporter=tap', testPath],
			},
			execCli: (cmd, argv, options) => execFileSync(cmd, argv, { ...options, env: {} }),
		});
		console.log(JSON.stringify({ proposal: result.result.output, validation, author: result.author }));
	} finally {
		await bridge?.close();
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await runOwner();
