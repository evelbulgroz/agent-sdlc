/**
 * Bubblewrap's classic-BPF seccomp program blocks asynchronous I/O interfaces whose
 * individual operations cannot be audited by strace. Unknown ABIs fail closed.
 */
export function prerequisiteSyscallFilter(platform: string, arch: string): Buffer {
	if (platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64')) {
		throw new Error('Unsupported prerequisite sandbox ABI');
	}
	const auditArch = arch === 'x64' ? 0xc000003e : 0xc00000b7;
	const unsupported = 0x00050026;
	const instructions: [number, number, number, number][] = [
		[0x20, 0, 0, 4],
		[0x15, 1, 0, auditArch],
		[0x06, 0, 0, unsupported],
		[0x20, 0, 0, 0],
	];
	if (arch === 'x64') {
		instructions.push([0x45, 0, 1, 0x40000000], [0x06, 0, 0, unsupported]);
	}
	for (const syscall of [425, 426, 427, ...(arch === 'x64' ? [206, 209] : [0, 2])]) {
		instructions.push([0x15, 0, 1, syscall], [0x06, 0, 0, unsupported]);
	}
	instructions.push([0x06, 0, 0, 0x7fff0000]);
	const program = Buffer.alloc(instructions.length * 8);
	for (const [index, [code, yes, no, value]] of instructions.entries()) {
		const offset = index * 8;
		program.writeUInt16LE(code, offset);
		program.writeUInt8(yes, offset + 2);
		program.writeUInt8(no, offset + 3);
		program.writeUInt32LE(value, offset + 4);
	}
	return program;
}
