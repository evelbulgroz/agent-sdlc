import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

test('@ac AC-05 @case AC-05.1 specifier points at packing and keeps the question rule', () => {
	const text = fs.readFileSync(new URL('./defaults/protocol/specifier.md', import.meta.url), 'utf8');
	assert.ok(text.includes('specPromptPacking'));
	assert.ok(text.includes('completeness.missingFields'));
	assert.ok(text.includes('Questions MUST only target unresolved fields'));
	assert.equal(text.includes('24576'), false);
});

test('@ac AC-06 @case AC-06.1 live specifier compatibility call receives the runtime root', () => {
	const text = fs.readFileSync(new URL('./role-executor.ts', import.meta.url), 'utf8');
	const source = ts.createSourceFile('role-executor.ts', text, ts.ScriptTarget.Latest, true);
	const calls = [];
	function visit(node) {
		if (ts.isCallExpression(node) && node.expression.getText(source) === 'validateProposalCompatibility') calls.push(node);
		ts.forEachChild(node, visit);
	}
	visit(source);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].arguments.length, 3);
	assert.match(calls[0].arguments[2].getText(source), /rootDir/);
	assert.match(text, /rootDir = this\.runtimeStore\.rootDir/);
});
