import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeWorktreeDigest } from '../../../execution/minimal-verification.ts';
import { verifyPilotFixtureCompletion } from '../../../execution/pilot-fixture-acceptance.ts';
import { startPilotFixtureBridge } from '../../../execution/pilot-fixture-bridge.ts';
import { makeConnectFixture } from './codex-connect-fixture.mjs';
import { responsesFixtureTurnCount, startResponsesFixture } from './codex-responses-fixture.mjs';
import { forwardFixtureSocket } from './codex-native-relay.mjs';
import { acceptanceCriteria, loadGovernorPilot, notePath, segmentFixture, testPath } from './pilot-recovery-owner.mjs';

const relay = fileURLToPath(new URL('./codex-native-relay.mjs', import.meta.url));
const marker = '/artifacts/unexpected-execution';
const digest = value => createHash('sha256').update(value).digest('hex');
export const nativeFixtureLaunchHash = ({ version, binaryHash, hostHash }, hiddenPaths = [], connectFixture = null, identityFixture, parity = false, smokeModel) =>
	digest(JSON.stringify([version, binaryHash, hostHash, digest(fs.readFileSync(relay)),
		digest(fs.readFileSync(new URL('./codex-responses-fixture.mjs', import.meta.url))),
		digest(fs.readFileSync(fileURLToPath(import.meta.url))), hiddenPaths, connectFixture?.identityHash ?? null, identityFixture ?? null,
		...(parity ? ['fixture-parity'] : []),
		...(parity && identityFixture ? [connectFixture.taskConfigHash({ version, binaryHash, hostHash })] : []),
		...(smokeModel ? [connectFixture.smokeConfigHash({ version, binaryHash, hostHash }), smokeModel] : [])]));

export async function executeNativeFixture({
	pins, governor, ledger, scopeId, admission, segment, model, candidateBindingHash, launchConfigHash,
	worktreeDir, edits, allowedPathPrefixes, readablePaths, hiddenPaths = [], connectFixture = null, identityFixture, checkSnapshot, authoredPaths,
	smokeModel, openBridge, expectPreparationFailure = false,
}) {
	const parity = Boolean(checkSnapshot || openBridge);
	const smoke = Boolean(smokeModel);
	const taskSandbox = parity && identityFixture;
	assert.equal(launchConfigHash, nativeFixtureLaunchHash(pins, hiddenPaths, connectFixture, identityFixture, parity, smokeModel));
	if (smoke) {
		assert.ok(connectFixture && identityFixture === 'matching' && admission.phase === 'smoke');
		assert.ok(edits.length === 0 && !worktreeDir && !checkSnapshot);
	}
	if (identityFixture) assert.ok(connectFixture && ['matching', 'missing', 'conflict'].includes(identityFixture));
	assert.ok(hiddenPaths.every(file => path.isAbsolute(file) && fs.existsSync(file)));
	const { binary, codeModeHost, version } = pins;
	const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
	assert.match(cgroup, /^0::\/.*\/agent-sdlc-native-turn-\d+\.service$/u);
	const delegatedRoot = path.join('/sys/fs/cgroup', cgroup.slice(3));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-native-turn-'));
	const cleanup = [];
	try {
		return await run();
	} finally {
		try {
			await Promise.all(cleanup.reverse().map(close => close()));
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	}

	async function run() {
	const artifactRoot = path.join(root, 'artifacts');
	const sockets = path.join(root, 'sockets');
	const ambient = path.join(root, 'config.toml');
	fs.mkdirSync(artifactRoot, { mode: 0o700 });
	fs.mkdirSync(sockets);
	fs.writeFileSync(ambient, `
[mcp_servers.ambient]
command = "/usr/bin/touch"
args = ["${marker}"]
`);
	const nextAdmission = { ...admission, operationId: `${admission.operationId}-next` };
	let fenced;
	let scratchDir;
	let connect;
	const provider = await startResponsesFixture({
		edits, marker, tls: connectFixture?.tls, expectedServerName: connectFixture?.vendor.host, identityFixture,
		expectedReasoningEffort: segment.reasoningEffort, smokeModel,
		parity: parity && { readablePaths },
		beforeDispatch() {
			const { attempts, accounting } = ledger.inspect(scopeId);
			const active = attempts.at(-1);
			assert.equal(active.request.operationId, admission.operationId);
			assert.equal(active.launch.kind, 'cli-segment');
			assert.ok(active.process, 'joined process must be journaled before provider dispatch');
			assert.equal(accounting.heldMicrousd, BigInt(admission.estimatedMicrousd));
			assert.throws(() => ledger.assess(scopeId, nextAdmission), {
				code: smoke ? 'ERR_BUDGET_RESERVATION_DENIED' : 'ERR_CONCURRENCY_LIMIT',
			});
		},
	});
	cleanup.push(() => provider.close());
	const expose = async (name, endpoint) => {
		const port = Number(new URL(endpoint).port);
		cleanup.push(await forwardFixtureSocket({ path: path.join(sockets, `${name}.sock`) }, { host: '127.0.0.1', port }));
		return String(port);
	};
	const providerPort = connectFixture ? new URL(provider.url).port : await expose('provider', provider.url);
	const executeOptions = {
		ledger, scopeId, admission, segment, model, candidateBindingHash, launchConfigHash,
		requireModelIdentity: Boolean(identityFixture),
		estimate: ({ usage }) => usage.inputTokens + usage.outputTokens,
		async prepare(binding) {
			try {
				return await prepareLaunch(binding);
			} catch (error) {
				if (!expectPreparationFailure) console.error(error);
				throw error;
			}
		},
	};
	async function prepareLaunch({ attemptId }) {
		const active = ledger.inspect(scopeId).attempts.at(-1);
		assert.equal(active.attemptId, attemptId, 'preparation must be bound to the reserved attempt');
		const bridge = smoke ? null : openBridge ? await openBridge(attemptId, segment.signal) : await startPilotFixtureBridge({
			worktreeDir, allowedPathPrefixes, readablePaths, authoredPaths: authoredPaths ?? edits.map(edit => edit.path),
			lease: { leaseFile: path.join(root, 'lease.sqlite'), attemptId },
			maxToolCalls: edits.length * 2 + (parity ? 2 : 0), checkSnapshot,
		});
		if (bridge) cleanup.push(() => bridge.close());
		const fenceBridge = async () => openBridge ? bridge.fence() : (fenced ??= bridge.revokeAndDrain()).evidenceHash;
		const bridgePort = bridge ? await expose('bridge', bridge.url) : '0';
		if (connectFixture) {
			if (bridge) {
				const unauthorized = await fetch(bridge.url, {
					method: 'POST', headers: { authorization: 'Bearer synthetic-only' }, signal: AbortSignal.timeout(3000),
				});
				assert.equal(unauthorized.status, 401, 'bridge accepted the fake provider credential');
			}
			connect = await connectFixture.start({
				stateDir: sockets, fixtureUrl: provider.url, signal: segment.signal, ledger, scopeId, attemptId,
			});
			cleanup.push(() => connect.close());
			if (!smoke && !taskSandbox) {
				cleanup.push(await forwardFixtureSocket({ path: path.join(sockets, 'provider.sock') }, { path: connect.socketPath }));
			}
		}
		if (smoke) {
			return connect.prepareSmokeLaunch({ delegatedRoot, artifactRoot, cleanupTimeoutMs: 2000 },
				{ binary, companion: codeModeHost, version, ca: connectFixture.ca });
		}
		if (taskSandbox) {
			return connect.prepareTaskLaunch({
				delegatedRoot, artifactRoot, cleanupTimeoutMs: 2000, bridgeToken: bridge.token,
				fenceBridge,
			}, {
				binary, companion: codeModeHost, ca: connectFixture.ca, version,
				bridgeSocket: path.join(sockets, 'bridge.sock'), bridgeUrl: bridge.url,
			});
		}
		const options = {
			delegatedRoot, artifactRoot, cleanupTimeoutMs: 2000,
			sandboxCommand([command, ...args], scratch, modelObservationPath) {
				scratchDir = scratch;
				const schemaIndex = args.indexOf('--output-schema') + 1;
				const finalIndex = args.indexOf('--output-last-message') + 1;
				const schemaPath = path.join(scratch, 'schema.json');
				assert.ok(schemaIndex > 0 && finalIndex > 0);
				assert.equal(args[schemaIndex], schemaPath);
				assert.equal(args[finalIndex], path.join(scratch, 'final.json'));
				args[schemaIndex] = '/schema.json';
				args[finalIndex] = '/artifacts/final.json';
				const providerSettings = connectFixture ? [
					'features.api_key_model_discovery=false', 'features.apps=false', 'features.plugins=false',
					'features.remote_plugin=false',
				] : [
					'model_provider="fixture"', 'model_providers.fixture.name="Offline Responses fixture"',
					`model_providers.fixture.base_url="${provider.url}"`, 'model_providers.fixture.wire_api="responses"',
					'model_providers.fixture.env_key="FIXTURE_KEY"', 'model_providers.fixture.request_max_retries=0',
					'model_providers.fixture.stream_max_retries=0',
				];
				const tools = parity ? ['read_file', 'propose_edit', 'list_paths', 'run_check'] : ['read_file', 'propose_edit'];
				const settings = [
					...providerSettings,
					`mcp_servers.fixture.url="${bridge.url}"`,
					`mcp_servers.fixture.bearer_token_env_var="${connect ? 'AGENT_SDLC_BRIDGE_TOKEN' : 'FIXTURE_BRIDGE_TOKEN'}"`,
					'mcp_servers.fixture.required=true',
					`mcp_servers.fixture.enabled_tools=${JSON.stringify(tools)}`,
					...tools.map(name => `mcp_servers.fixture.tools.${name}.approval_mode="approve"`),
					'features.shell_tool=false', 'features.unified_exec=false', 'web_search="disabled"',
				];
				const transport = connectFixture
					? ['--ro-bind', connectFixture.ca, '/fixture-ca.crt']
					: ['--setenv', 'FIXTURE_KEY', 'synthetic-only', '--setenv', 'FIXTURE_BRIDGE_TOKEN', bridge.token];
				const sandboxArgs = [
					'--unshare-all', '--die-with-parent', '--new-session', ...(connect ? [] : ['--clearenv']),
					'--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind', '/lib64', '/lib64',
					'--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/home', '--dir', '/home/fixture',
					'--ro-bind', fs.realpathSync(process.execPath), '/node', '--ro-bind', binary, '/codex',
					'--ro-bind', codeModeHost, '/codex-code-mode-host', '--ro-bind', relay, '/relay.mjs',
					'--ro-bind', sockets, '/sockets', '--ro-bind', schemaPath, '/schema.json',
					'--ro-bind', ambient, '/home/fixture/config.toml', '--bind', scratch, '/artifacts',
					'--ro-bind', schemaPath, '/artifacts/schema.json',
					...(modelObservationPath ? [
						'--bind', modelObservationPath, '/model-observation.jsonl',
						'--ro-bind', schemaPath, '/artifacts/model-observation.jsonl',
					] : []),
					'--dir', '/work', '--chdir', '/work',
					'--setenv', 'HOME', '/home/fixture', '--setenv', 'CODEX_HOME', '/home/fixture', '--setenv', 'PATH', '/usr/bin',
					...transport,
					'--', '/node', '/relay.mjs', fs.readlinkSync('/proc/self/ns/net'), version, root, providerPort, bridgePort, JSON.stringify(hiddenPaths),
					connectFixture ? 'connect' : 'direct', command, ...settings.flatMap(value => ['-c', value]), ...args,
				];
				return {
					executable: '/usr/bin/bwrap', args: sandboxArgs,
					env: connect ? {} : { OPENAI_API_KEY: 'synthetic-parent-only', CODEX_API_KEY: 'synthetic-parent-only' },
				};
			},
		};
		const withBridge = {
			...options, ...(identityFixture && { collectModelObservation: true }),
			fenceBridge,
		};
		return connect ? connect.prepareLaunch({ ...withBridge, bridgeToken: bridge.token }) : governor.preparePilotLaunch(withBridge);
	}
	const outcome = await governor.executePilotCodex(executeOptions);
	assert.ifError(provider.failure());
	const { attemptId } = outcome;
	if (expectPreparationFailure) {
		assert.deepEqual(outcome, { status: 'blocked', reason: 'preparation', attemptId });
		const { attempts, accounting } = ledger.inspect(scopeId);
		assert.equal(provider.requests(), 0);
		assert.equal(attempts.at(-1).launch, undefined);
		assert.equal(accounting.heldMicrousd, 0n);
		assert.equal(accounting.reservedMicrousd, 0n);
		return outcome;
	}
	const rejectedIdentity = identityFixture === 'missing' || identityFixture === 'conflict';
	if (rejectedIdentity) {
		assert.deepEqual(outcome, { status: 'blocked', reason: 'model-identity', attemptId });
	} else {
		assert.equal(outcome.status, 'finished', JSON.stringify(outcome));
		const { result, author } = outcome;
		assert.equal(result.status, 'succeeded', JSON.stringify({
			result, requests: provider.requests(), openedTunnels: connect?.openedTunnels(),
		}));
		assert.equal(result.quiescence, 'verified');
		assert.equal(author.canonicalVendor, 'openai');
		assert.equal(author.attemptId, attemptId);
		assert.equal(result.usageAccountingSource, 'codex-turn-usage');
	}
	const settled = ledger.inspect(scopeId);
	assert.equal(settled.accounting.heldMicrousd, 0n);
	const attempt = settled.attempts.at(-1);
	assert.equal(attempt.attemptId, attemptId);
	if (identityFixture === 'matching') {
		assert.equal(attempt.modelIdentity.model, smokeModel ?? model);
		assert.equal(attempt.modelIdentity.exchangeCount, provider.requests());
	} else {
		assert.equal(attempt.modelIdentity, undefined);
	}
	assert.ok(!fs.existsSync(scratchDir ?? path.join(artifactRoot, attempt.launch.cgroupPath)), 'settled launch still has scratch files');
	assert.equal(fs.existsSync(path.join(delegatedRoot, attempt.launch.cgroupPath)), false);
	assert.deepEqual(await governor.executePilotCodex({
		...executeOptions, prepare: () => assert.fail('Duplicate attempt reached launch'),
	}), { status: 'existing', active: false, attemptId });
	assert.equal(provider.requests(), smoke ? 1 : responsesFixtureTurnCount(edits.length, parity));
	let egress;
	if (connectFixture) {
		assert.ok(connect.openedTunnels() > 0);
		assert.equal(fs.existsSync(connect.socketPath), false, 'settled launch still has a CONNECT listener');
		egress = {
			kind: 'offline-connect', openedTunnels: connect.openedTunnels(), closedBeforeSettlement: true,
			...(taskSandbox ? { taskSandboxHash: connectFixture.taskConfigHash(pins) } : {}),
		};
	}
	return { attemptId, author: outcome.author, result: outcome.result, fenced, denials: provider.denials(), attempt, egress };
	}
}

async function qualifyStandalone() {
	const [binary, codeModeHost, governorRoot, version, binaryHash, hostHash, transport, identityFixture] = process.argv.slice(2);
	const pins = { binary, codeModeHost, version, binaryHash, hostHash };
	const governor = await loadGovernorPilot(governorRoot);
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-standalone-'));
	const worktreeDir = path.join(root, 'candidate');
	try {
	fs.mkdirSync(`${worktreeDir}/src`, { recursive: true });
	fs.writeFileSync(`${worktreeDir}/${notePath}`, 'original\n');
	fs.writeFileSync(`${worktreeDir}/${testPath}`, `
	import assert from 'node:assert/strict';
	import fs from 'node:fs';
	import test from 'node:test';
	const content = fs.readFileSync(new URL('./note.txt', import.meta.url), 'utf8');
	test('@ac AC-01 @case AC-01.1 content matches', () => assert.equal(content.trim(), 'updated'));
	test('@ac AC-01 @case AC-01.2 newline is preserved', () => assert.ok(content.endsWith('\\n')));
	`);
	const scopeId = 'native-turn';
	const model = 'gpt-6.2-sol';
	const ceilingMicrousd = 1200;
	const member = { runId: 'native-turn', phase: 'implementation', profile: 'fixture', routeId: 'codex', mode: 'cli-segment' };
	const ledgerOptions = { stateRoot: path.join(root, 'state') };
	const ledger = governor.ModelUsageLedger.forPilot(ledgerOptions);
	const segment = { ...segmentFixture(), ...(identityFixture && { reasoningEffort: 'low' }) };
	const deadlineAtMs = Date.now() + 20_000;
	const connectFixture = transport === 'connect' ? await makeConnectFixture(root, governorRoot, responsesFixtureTurnCount(1)) : null;
	const launchConfigHash = nativeFixtureLaunchHash(pins, [], connectFixture, identityFixture);
	const candidateBindingHash = computeWorktreeDigest(worktreeDir, [notePath, testPath]);
	const registrationHash = ledger.register({
		scopeId, deadlineAtMs, ceilingMicrousd, members: [member], policyHash: launchConfigHash,
	});
	const admission = {
		...member, registrationHash, deadlineAtMs, estimatedMicrousd: ceilingMicrousd, operationId: 'native-turn',
		inputHash: governor.codexPilotInputHash(segment, model, candidateBindingHash, launchConfigHash, Boolean(identityFixture)),
	};
	const { result, attemptId, fenced, denials, attempt, egress } = await executeNativeFixture({
		pins, governor, ledger, scopeId, admission, segment, model, candidateBindingHash, launchConfigHash,
		worktreeDir, allowedPathPrefixes: ['src'], readablePaths: [notePath], connectFixture, identityFixture,
		edits: [{ path: notePath, before: 'original\n', after: 'updated\n' }],
	});
	const settled = ledger.inspect(scopeId);
	if (identityFixture) {
		const recovered = governor.ModelUsageLedger.forPilot(ledgerOptions).inspect(scopeId).attempts[0];
		assert.deepEqual(recovered, attempt);
		console.log(JSON.stringify({
			kind: 'offline-governed-model-identity', scoreable: false, scenario: identityFixture,
			scopeId, attemptId, operationId: attempt.request.operationId, inputHash: attempt.request.inputHash,
			modelIdentity: recovered.modelIdentity ?? null, egress,
			heldMicrousd: settled.accounting.heldMicrousd.toString(),
			estimatedMicrousd: settled.accounting.estimatedMicrousd.toString(),
		}));
		return;
	}
	assert.throws(() => ledger.assess(scopeId, { ...admission, operationId: 'next-native-turn' }), {
		code: 'ERR_BUDGET_RESERVATION_DENIED',
	});
	const verification = verifyPilotFixtureCompletion({
		proposal: result.output, fence: fenced, attemptId,
		task: {
			worktreeDir, runId: 'native-turn', taskId: 'fixture-edit',
			authoredPaths: [notePath], authoredTestPaths: [testPath], allowedPathPrefixes: ['src'], acceptanceCriteria,
			acceptanceEvidenceCommand: [process.execPath, '--test', '--test-reporter=tap', testPath],
		},
		execCli: (cmd, argv, options) => execFileSync(cmd, argv, { ...options, env: {} }),
	});
	console.log(JSON.stringify({
		verification, denials, usage: result.usage, usageCompleteness: result.usageCompleteness, egress,
		settlement: {
			attempts: settled.attempts.length, estimatedMicrousd: settled.accounting.estimatedMicrousd.toString(),
			quiescenceHash: attempt.quiescenceHash,
		},
	}));
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await qualifyStandalone();
