import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const PARAGRAPH = 'A default product plan admits at most five slices whose kind is vertical or activation. Enabling slices stay outside that count and still own no acceptance criteria. One further vertical or activation slice belongs in a later spec file docs/specs/drafts/<later-slug>.md with sibling docs/specs/drafts/<later-slug>.tasks.json. That later file\'s Assumptions contain one bullet of the form Earlier spec: <repository-relative path of the earlier markdown>. Its Acceptance criteria do not copy a line from the earlier file. Do not merge slices to stay under the count. Do not place two tasks in one slice so they share its acceptance criteria. Do not raise maxLogicalDispatches. The capacity formula is in `$AGENT_SDLC_PATH/policy/README.md`. `check-spec` does not reject the extra slice.';
const KIND_END = 'owning `taskId`.';

const text = fs.readFileSync(new URL('./skill-templates/specification-workflow/SKILL.md', import.meta.url), 'utf8');
const section = text.slice(text.indexOf('## Task manifest'));

function insertedParagraph() {
	const at = section.indexOf(KIND_END);
	assert.ok(at >= 0);
	const after = section.slice(at + KIND_END.length).replace(/^\s+/, '');
	assert.ok(after.startsWith(PARAGRAPH));
	return PARAGRAPH;
}

test('@ac AC-01 @case AC-01.1 the task manifest states at most five vertical or activation slices', () => {
	assert.match(insertedParagraph(), /at most five slices whose kind is vertical or activation/);
});

test('@ac AC-01 @case AC-01.2 enabling slices stay outside the count and own no acceptance criteria', () => {
	assert.match(insertedParagraph(), /Enabling slices stay outside that count and still own no acceptance criteria/);
});

test('@ac AC-01 @case AC-01.3 a later spec file cites the earlier markdown and does not copy its line', () => {
	const paragraph = insertedParagraph();
	assert.match(paragraph, /docs\/specs\/drafts\/<later-slug>\.md/);
	assert.match(paragraph, /Earlier spec:/);
	assert.match(paragraph, /do not copy a line from the earlier file/);
});

test('@ac AC-01 @case AC-01.4 the task manifest forbids merging slices or sharing acceptance criteria', () => {
	const paragraph = insertedParagraph();
	assert.match(paragraph, /Do not merge slices to stay under the count/);
	assert.match(paragraph, /Do not place two tasks in one slice/);
});

test('@ac AC-01 @case AC-01.5 the task manifest points at the capacity formula and omits 24576', () => {
	const paragraph = insertedParagraph();
	assert.match(paragraph, /Do not raise maxLogicalDispatches/);
	assert.match(paragraph, /policy\/README\.md/);
	assert.match(paragraph, /check-spec` does not reject the extra slice/);
	assert.equal(section.includes('24576'), false);
	assert.ok(text.split('\n').length <= 500);
	assert.ok(Buffer.byteLength(text) <= 20480);
});
