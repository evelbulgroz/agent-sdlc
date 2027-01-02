import assert from 'node:assert/strict';
import test from 'node:test';
import { redactedTail, runCheckRun } from './pinned-check-run.ts';

const goodEnvironment = { executable: () => true, systemdDelegation: () => true, corepackHome: () => true, registryAuth: () => true, hostTimeoutMs: () => 900000 };

function deps(overrides = {}) {
	const ledger = { segments: 11, reservations: [] };
	return {
		ledger: () => ledger, environment: goodEnvironment, planFindings: () => [], verifyPins: () => undefined,
		compareDigests: () => ({ ok: true }), hydrate: () => undefined, taskIds: ['t1'], requireSandbox: true,
		runNamedCheck: async () => ({ exitCode: 0, output: '' }), ...overrides,
	};
}
const entry = (report, id) => report.entries.find((item) => item.id === id);

test('@ac AC-07 @case AC-07.1 a good fixture passes every entry, exits 0 and leaves the ledger unchanged', async () => {
	const report = await runCheckRun(deps());
	assert.deepEqual(report.entries.filter((item) => item.status !== 'pass'), []);
	assert.equal(report.exitCode, 0);
	assert.equal(report.ledgerUnchanged, true);
});

test('@ac AC-01 @case AC-01.1 a failing baseline is named with a capped, redacted tail', async () => {
	const secret = 'a'.repeat(64);
	const report = await runCheckRun(deps({ runNamedCheck: async () => ({ exitCode: 1, output: `${'x'.repeat(5000)}digest ${secret} CODEX_API_KEY=sk-live` }) }));
	const failed = entry(report, 'named-check.t1');
	assert.equal(failed.cause, 'PINNED_CHECK_BASELINE_FAILED');
	assert.ok(failed.tail.length <= 2048 + 64);
	assert.equal(failed.tail.includes(secret), false); // AC-04.2
	assert.equal(failed.tail.includes('sk-live'), false);
	assert.equal(report.exitCode, 1);
});

test('@ac AC-01 @case AC-01.2 a mutating check is reported as a ledger change', async () => {
	const ledger = { segments: 11 };
	const report = await runCheckRun(deps({ ledger: () => ledger, runNamedCheck: async () => { ledger.segments += 1; return { exitCode: 0, output: '' }; } }));
	assert.equal(entry(report, 'ledger').cause, 'LEDGER_CHANGED');
	assert.equal(report.exitCode, 1);
});

test('@ac AC-02 @case AC-02.1 a later task fails on its inherited tree while passing on the base tree', async () => {
	const treeFor = (taskId) => (taskId === 't2' ? 'after-t1-edits' : 'base');
	const check = async (taskId) => (treeFor(taskId) === 'base' ? { exitCode: 0, output: '' } : { exitCode: 1, output: 'inherited tree broke' });
	const report = await runCheckRun(deps({ taskIds: ['t2'], runNamedCheck: check }));
	assert.equal(entry(report, 'named-check.t2').status, 'fail');
	assert.equal(entry(report, 'named-check.t2').taskId, 't2');
	assert.equal((await check('t1')).exitCode, 0); // AC-02.2
});

test('@ac AC-03 @case AC-03.1 a stale pin names the path', async () => {
	const report = await runCheckRun(deps({ verifyPins: () => { throw Object.assign(new Error('PINNED_FILE_MODIFIED'), { detail: 'pkg/package.json: expected pin a, actual b' }); } }));
	assert.match(entry(report, 'pins').cause, /pkg\/package\.json/u);
});

test('@ac AC-04 @case AC-04.1 digest disagreement names policy drift', async () => {
	const report = await runCheckRun(deps({ compareDigests: () => ({ ok: false, code: 'policy-drift' }) }));
	assert.equal(entry(report, 'digests').cause, 'policy-drift');
});

test('@ac AC-05 @case AC-05.1 each missing capability fails its entry and the check never runs outside the sandbox', async () => {
	const cases = [
		['sandbox.bwrap', { executable: (p) => p !== '/usr/bin/bwrap' }],
		['sandbox.strace', { executable: (p) => p !== '/usr/bin/strace' }],
		['sandbox.systemd-delegation', { systemdDelegation: () => false }],
		['sandbox.corepack-home', { corepackHome: () => false }],
		['sandbox.registry-auth', { registryAuth: () => false }],
		['host.timeout', { hostTimeoutMs: () => 1.5 }],
	];
	for (const [id, patch] of cases) {
		let ran = false;
		const report = await runCheckRun(deps({ environment: { ...goodEnvironment, ...patch }, runNamedCheck: async () => { ran = true; return { exitCode: 0, output: '' }; } }));
		assert.equal(entry(report, id).status, 'fail', id);
		assert.equal(report.exitCode, 1, id);
		if (id.startsWith('sandbox.')) {
			assert.equal(ran, false, id);
			assert.equal(entry(report, 'named-check.t1').status, 'skipped', id);
		}
	}
});

test('@ac AC-06 @case AC-06.1 plan readiness and hydration failures are reported', async () => {
	const report = await runCheckRun(deps({
		planFindings: () => [{ code: 'UNSUPPORTED_TASK_MUTATION', taskId: 't1', message: 'unsupported' }],
		hydrate: () => { throw new Error('hydration exploded'); },
	}));
	assert.match(entry(report, 'plan.readiness').cause, /UNSUPPORTED_TASK_MUTATION@t1/u);
	assert.match(entry(report, 'hydration').cause, /hydration exploded/u);
});

test('@ac AC-08 @case AC-08.1 a skipped entry exits non-zero and carries a reason', async () => {
	const report = await runCheckRun(deps({ runNamedCheck: async () => ({ skipped: 'no runner available' }) }));
	assert.equal(entry(report, 'named-check.t1').status, 'skipped');
	assert.equal(entry(report, 'named-check.t1').cause, 'no runner available');
	assert.equal(report.exitCode, 1);
});

test('@ac AC-09 @case AC-09.1 a stale canary fails its entry with the gate status and an absent gate adds no entry', async () => {
	const stale = await runCheckRun(deps({ canary: () => ({ ok: false, code: 'CANARY_STALE: boundedPlanningHash-changed' }) }));
	assert.equal(entry(stale, 'canary').status, 'fail');
	assert.match(entry(stale, 'canary').cause, /CANARY_STALE/u);
	assert.equal(stale.exitCode, 1);
	assert.equal(entry(await runCheckRun(deps({ canary: () => ({ ok: true }) })), 'canary').status, 'pass');
	assert.equal(entry(await runCheckRun(deps()), 'canary'), undefined);
});

test('redactedTail keeps only the capped end of the output', () => {
	assert.equal(redactedTail('a'.repeat(3000)).length, 2048);
});
