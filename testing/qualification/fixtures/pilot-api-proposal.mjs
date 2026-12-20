import { z } from 'zod';
import { startPilotFixtureBridge } from '../../../execution/pilot-fixture-bridge.ts';
import { Hash, RelPath } from '../../../policy/contracts/quality-primitives.ts';

const Proposal = z.strictObject({
	summary: z.string().trim().min(1).max(256),
	edits: z.array(z.strictObject({
		path: RelPath, expectedFileHash: Hash, content: z.string().max(4096),
	})).min(1).max(8),
});

const string = { type: 'string' };
export const apiProposalSchema = {
	type: 'object', additionalProperties: false, required: ['summary', 'edits'],
	properties: {
		summary: string,
		edits: {
			type: 'array', items: {
				type: 'object', additionalProperties: false, required: ['path', 'expectedFileHash', 'content'],
				properties: { path: string, expectedFileHash: string, content: string },
			},
		},
	},
};

export async function applyApiProposal({ worktreeDir, lease, manifest, output }) {
	const { summary, edits } = Proposal.parse(output);
	const paths = edits.map(edit => edit.path);
	if (new Set(paths).size !== paths.length || paths.some(file =>
		!manifest.readablePaths.includes(file) || !manifest.planning.authoredPaths.includes(file))) {
		throw new Error('API proposal contains duplicate or unapproved edits');
	}
	const bridge = await startPilotFixtureBridge({
		worktreeDir, lease, allowedPathPrefixes: manifest.planning.allowedPathPrefixes,
		readablePaths: manifest.readablePaths, authoredPaths: manifest.planning.authoredPaths, maxToolCalls: edits.length * 2,
	});
	const call = async (name, args) => {
		const response = await fetch(bridge.url, {
			method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'content-type': 'application/json' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
			signal: AbortSignal.timeout(3000),
		});
		if (!response.ok) throw new Error('API proposal bridge request failed');
		const { result } = await response.json();
		const content = JSON.parse(result.content[0].text);
		if (result.isError) throw new Error(`API proposal bridge rejected ${name}: ${content.reason}`);
		return content;
	};
	try {
		for (const { path, expectedFileHash } of edits) {
			const read = await call('read_file', { path });
			if (read.candidateRevision !== 0 || read.hash !== expectedFileHash) {
				throw new Error('API proposal is stale for the candidate');
			}
		}
		let candidateRevision = 0;
		for (const { path, expectedFileHash, content } of edits) {
			const result = await call('propose_edit', {
				path, candidateRevision, expectedFileHash, change: { kind: 'replace', content },
			});
			candidateRevision = result.candidateRevision;
		}
		return { proposal: { summary }, fence: bridge.revokeAndDrain() };
	} finally {
		await bridge.close();
	}
}
