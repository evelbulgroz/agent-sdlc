import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const FIVE = 'A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count and still own no acceptance criteria. One further vertical or activation slice belongs in a later spec file docs/specs/drafts/<later-slug>.md with sibling docs/specs/drafts/<later-slug>.tasks.json. That later file\'s Assumptions contain one bullet of the form Earlier spec: <repository-relative path of the earlier markdown>. Its Acceptance criteria do not copy a line from the earlier file. Do not merge slices to stay under the count. Do not place two tasks in one slice so they share its acceptance criteria. Do not raise maxLogicalDispatches. The capacity formula is in `$AGENT_SDLC_PATH/policy/README.md`. `check-spec` does not reject the extra slice.';
const INSERTED = 'One vertical slice owns one behavior and the tests that prove it. A second behavior is a later slice in the same manifest with its own acceptance criteria. Do not split one behavior across two tasks in that slice. A case whose proving file is omitted by the slice verification command is its own criterion on a slice whose verification command runs that file. A task that changes an assertion an existing spec already pins lists that spec as an authored path. Stay inside the ceilings in `$AGENT_SDLC_PATH/policy/README.md`. Do not raise those ceilings. A task that passes `check-spec` under those ceilings can still be too wide to finish in one attempt.';
const KIND_END = 'owning `taskId`.';

const text = fs.readFileSync(new URL('./skill-templates/specification-workflow/SKILL.md', import.meta.url), 'utf8');
const section = text.slice(text.indexOf('## Task manifest'));

function insertedParagraph() {
	const at = section.indexOf(KIND_END);
	assert.ok(at >= 0);
	const after = section.slice(at + KIND_END.length).replace(/^\s+/, '');
	assert.ok(after.startsWith(FIVE));
	const next = after.slice(FIVE.length).replace(/^\s+/, '');
	assert.ok(next.startsWith(INSERTED));
	return INSERTED;
}

test('@ac AC-03 @case AC-03.1 the slice paragraph gives one behavior its own acceptance criteria', () => {
	const paragraph = insertedParagraph();
	assert.match(paragraph, /One vertical slice owns one behavior and the tests that prove it/);
	assert.match(paragraph, /a later slice in the same manifest with its own acceptance criteria/);
});

test('@ac AC-03 @case AC-03.2 the slice paragraph keeps one behavior in that slice', () => {
	assert.match(insertedParagraph(), /Do not split one behavior across two tasks in that slice/);
});

test('@ac AC-03 @case AC-03.3 a case the verification command omits gets its own slice', () => {
	assert.match(
		insertedParagraph(),
		/A case whose proving file is omitted by the slice verification command is its own criterion on a slice whose verification command runs that file/,
	);
});

test('@ac AC-03 @case AC-03.4 the slice paragraph stays inside the published ceilings', () => {
	const paragraph = insertedParagraph();
	assert.match(paragraph, /lists that spec as an authored path/);
	assert.match(paragraph, /Stay inside the ceilings in `\$AGENT_SDLC_PATH\/policy\/README\.md`/);
	assert.match(paragraph, /Do not raise those ceilings/);
	assert.match(paragraph, /can still be too wide to finish in one attempt/);
	assert.equal(section.includes('24576'), false);
	const data = Buffer.from(text);
	let lines = 0;
	for (const byte of data) if (byte === 10) lines += 1;
	assert.ok(lines <= 500 && data.length <= 20480);
});
