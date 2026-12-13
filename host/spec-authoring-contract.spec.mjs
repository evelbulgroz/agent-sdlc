import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('@ac AC-04 @case AC-04.1 host authoring contract points at engine packing and splitting', () => {
	const text = fs.readFileSync(new URL('./skill-templates/specification-workflow/SKILL.md', import.meta.url), 'utf8');
	assert.ok(text.includes('specPromptPacking.fits'));
	assert.ok(text.includes('check-spec'));
	assert.match(text, /split.*before `shell start`/);
	assert.match(text, /does not restate the byte count/);
	const packingAt = text.indexOf('does not restate the byte count');
	const packingStart = text.lastIndexOf('\n\n', packingAt);
	assert.equal(text.slice(packingStart + 2, packingAt).includes('24576'), false);
	const sizeSection = text.slice(text.indexOf('## Implementation file size'), text.indexOf('## Check and hand off'));
	assert.equal(sizeSection.includes('24576'), true);
	assert.equal(text.replace(sizeSection, '').includes('24576'), false);
});
