import assert from 'node:assert/strict';
import test from 'node:test';
import { prerequisiteSyscallFilter } from './prerequisite-syscall-filter.ts';

function decide(filter, arch, syscall) {
	let accumulator = 0;
	for (let offset = 0; offset < filter.length;) {
		const code = filter.readUInt16LE(offset);
		const yes = filter[offset + 2];
		const no = filter[offset + 3];
		const value = filter.readUInt32LE(offset + 4);
		offset += 8;
		if (code === 0x20) accumulator = value === 4 ? arch : syscall;
		else if (code === 0x15) offset += 8 * (accumulator === value ? yes : no);
		else if (code === 0x45) offset += 8 * ((accumulator & value) !== 0 ? yes : no);
		else if (code === 0x06) return value;
		else throw new Error(`unexpected BPF instruction ${code}`);
	}
	throw new Error('filter has no return');
}

test('@ac AC-02 @case AC-02.1 blocks unauditable async file mechanisms while preserving ordinary file syscalls', () => {
	for (const [platform, arch, setup, submit, openat] of [
		['x64', 0xc000003e, 206, 209, 257],
		['arm64', 0xc00000b7, 0, 2, 56],
	]) {
		const filter = prerequisiteSyscallFilter('linux', platform);
		for (const syscall of [setup, submit, 425, 426, 427]) {
			assert.equal(decide(filter, arch, syscall), 0x00050026);
		}
		assert.equal(decide(filter, arch, openat), 0x7fff0000);
		assert.equal(decide(filter, 0x40000003, openat), 0x00050026);
		if (platform === 'x64') assert.equal(decide(filter, arch, 0x40000000 | openat), 0x00050026);
	}
});

test('@ac AC-02 @case AC-02.4 unsupported operating systems and architectures fail closed', () => {
	assert.throws(() => prerequisiteSyscallFilter('darwin', 'arm64'), /unsupported/i);
	assert.throws(() => prerequisiteSyscallFilter('linux', 'riscv64'), /unsupported/i);
});
