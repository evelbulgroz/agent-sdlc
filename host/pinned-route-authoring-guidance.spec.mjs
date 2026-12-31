import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';

const text = fs.readFileSync(new URL('./skill-templates/specification-workflow/SKILL.md', import.meta.url), 'utf8');
const HEADING = '## Pinned route authoring';
const start = text.indexOf(HEADING);
const rest = text.slice(start + HEADING.length);
const nextHeading = rest.search(/^## /m);
const section = start < 0 ? '' : HEADING + (nextHeading < 0 ? rest : rest.slice(0, nextHeading));
const firstSentence = section.slice(HEADING.length).trim().split(/(?<=\.)\s/)[0];

test('@ac AC-01 @case AC-01.1 the first sentence limits the rules to runs with --implementation-route', () => {
	assert.match(firstSentence, /apply only when the run uses `--implementation-route`/);
});

test('@ac AC-06 @case AC-06.1 the section admits the API plan shape and an enabling slice', () => {
	assert.equal(section.includes('exactly one task in exactly one vertical slice'), false);
	assert.equal(section.includes('Do not put an enabling slice first'), false);
	assert.match(section, /same slices and tasks as an API product plan, including an enabling slice/);
});

test('@ac AC-01 @case AC-01.3 the section requires a 2.0.0 manifest even for a single task', () => {
	assert.match(section, /Write a manifest even for a single task, with `schemaVersion` `2\.0\.0`/);
});

test('@ac AC-02 @case AC-02.1 the implementation block has its own 1.0.0 version and edits equal authoredPaths', () => {
	assert.match(section, /`implementation` block with its own `schemaVersion` `1\.0\.0`/);
	assert.match(section, /`edits` paths equal `authoredPaths`/);
});

test('@ac AC-02 @case AC-02.2 create-text is for absent paths and replace-text for existing text files', () => {
	assert.match(section, /`create-text` for a path absent from the base tree/);
	assert.match(section, /`replace-text` for an existing text file/);
});

test('@ac AC-02 @case AC-02.3 checkIds include a registered check whose argv equals verificationCommand', () => {
	assert.match(section, /`checkIds` include a registered check whose argv equals `verificationCommand`/);
});

test('@ac AC-02 @case AC-02.4 every denied task field is named', () => {
	const denied = section.match(/- \*\*Denied fields\.\*\*[^\n]*/)?.[0] ?? '';
	for (const field of ['retirement', 'removedPaths', 'generatedOutputs', 'generatorCommand', 'dependencyMutations']) {
		assert.ok(denied.includes(`\`${field}\``), field);
	}
	assert.match(denied, /denied when set/);
});

test('@ac AC-06 @case AC-06.3 the pre-segment check is a baseline on the inherited tree and stores no receipt', () => {
	assert.match(section, /baseline that must already exit cleanly/);
	assert.match(section, /must pass on the base tree before Codex starts/);
	assert.match(section, /must pass on the tree it inherits/);
	assert.match(section, /baseline stores no acceptance receipt/);
	assert.match(section, /names a spec file the task has not created yet/);
});

test('@ac AC-06 @case AC-06.4 a failed check ends the run with no repair attempt', () => {
	assert.match(section, /fails its check ends the run with no repair attempt/);
});

test('@ac AC-03 @case AC-03.3 a type error fails only when the check includes the type checker and shapes are stated', () => {
	assert.match(section, /type error fails the run only when the registered check argv includes the type checker/);
	assert.match(section, /State the existing type shapes/);
});

test('@ac AC-04 @case AC-04.1 a semicolon inside case text is rejected as INVALID_CASE', () => {
	assert.match(section, /rejects a semicolon inside case text as `INVALID_CASE`/);
});

test('@ac AC-04 @case AC-04.2 the author asserts a data attribute or test id the task controls', () => {
	assert.match(section, /Assert a `data-\*` attribute or test id the task controls/);
});

test('@ac AC-04 @case AC-04.3 computed CSS and third-party role and ARIA assertions are discouraged', () => {
	assert.match(section, /Do not assert computed CSS, or the role and ARIA attributes of a third-party component/);
});

test('@ac AC-05 @case AC-05.1 the section points to the route document', () => {
	assert.ok(section.includes('`$AGENT_SDLC_PATH/host/implementation-routes.md`'));
});

test('@ac AC-06 @case AC-06.2 the section points at the Task manifest section and copies no other digit', () => {
	assert.match(section, /Task manifest section/);
	assert.equal(/\d/.test(section.replaceAll('2.0.0', '').replaceAll('1.0.0', '')), false);
	assert.equal(section.includes('PINNED_QA_HANDOFF_PENDING'), false);
});

test('@ac AC-05 @case AC-05.3 existing headings keep their order and the new heading follows Task manifest', () => {
	const headings = text.match(/^## .+$/gm);
	const expected = [
		'## Output structure', '## Acceptance criteria grammar', '## Product obligations',
		'## Implementation file size', '## Check and hand off', '## Task manifest', HEADING,
	];
	assert.deepEqual(headings.filter((heading) => expected.includes(heading)), expected);
	assert.equal(headings.at(-1), HEADING);
});

test('@ac AC-05 @case AC-05.4 the acceptance criteria grammar block is unchanged', () => {
	const from = text.indexOf('## Acceptance criteria grammar');
	const block = text.slice(from, text.indexOf('## Product obligations'));
	assert.equal(createHash('sha256').update(block).digest('hex'), 'a71a3b3bf8b83798aa29afbf5c27ce473a6bb1b99128d1bca464e97f903c31b0');
});
