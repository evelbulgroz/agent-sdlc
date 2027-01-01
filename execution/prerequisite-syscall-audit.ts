export type PrerequisiteAuditFailure = 'denied-write' | 'audit-incomplete';

const MUTATIONS = new Set([
	'creat', 'mkdir', 'mkdirat', 'rmdir', 'unlink', 'unlinkat', 'rename', 'renameat', 'renameat2',
	'link', 'linkat', 'symlink', 'symlinkat', 'mknod', 'mknodat', 'chmod', 'fchmod', 'fchmodat', 'fchmodat2',
	'chown', 'fchown', 'fchownat', 'lchown', 'truncate', 'ftruncate', 'fallocate',
	'utime', 'utimes', 'futimesat', 'utimensat', 'setxattr', 'lsetxattr', 'fsetxattr',
	'removexattr', 'lremovexattr', 'fremovexattr', 'write', 'writev', 'pwrite64',
	'pwritev', 'pwritev2', 'sendfile', 'copy_file_range', 'splice',
]);
const BLOCKED_ASYNC = new Set(['io_uring_setup', 'io_uring_enter', 'io_uring_register', 'io_setup', 'io_submit']);

function isWriteAttempt(name: string, call: string): boolean {
	if (MUTATIONS.has(name)) return true;
	if (name === 'open' || name === 'openat' || name === 'openat2') {
		return /O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND|TMPFILE)\b/.test(call);
	}
	if (name === 'mmap' || name === 'mmap2') return /\bPROT_WRITE\b/.test(call) && /\bMAP_SHARED(?:_VALIDATE)?\b/.test(call);
	if (name === 'mprotect' || name === 'pkey_mprotect') return /\bPROT_WRITE\b/.test(call);
	if (name === 'ioctl') {
		return !/^ioctl\([012](?:<(?:\/dev\/null(?:<char \d+:\d+>)?|pipe:\[\d+\]|UNIX-STREAM:\[\d+(?:->\d+)?\])>)?,\s*(?:TCGETS|TCGETS2|TIOCGWINSZ),/.test(call);
	}
	return false;
}

/**
 * Inspect bounded in-memory strace output; callers must separately require a successful tracer exit,
 * the configured syscall filter, and full collection. No trace text is returned or persisted.
 */
export function inspectPrerequisiteTrace(trace: string): PrerequisiteAuditFailure | null {
	if (!trace || !trace.endsWith('\n')) return 'audit-incomplete';
	const pending = new Map<string, { name: string; prefix: string }>();
	let calls = 0;
	let denied = false;
	for (const line of trace.split('\n')) {
		if (!line) continue;
		const match = /^(?:\[pid\s+(\d+)\]\s*|(\d+)\s+)?(.*)$/.exec(line);
		if (!match) return 'audit-incomplete';
		const pid = match[1] ?? match[2] ?? 'main';
		let call = match[3] ?? '';
		if (/^(?:--- .+ ---|\+\+\+ .+ \+\+\+)$/.test(call)) continue;
		const resumed = /^<\.\.\. ([a-zA-Z0-9_]+) resumed>(.*)$/.exec(call);
		if (resumed) {
			const previous = pending.get(pid);
			if (!previous || previous.name !== resumed[1]) return 'audit-incomplete';
			pending.delete(pid);
			call = `${previous.prefix}${resumed[2] ?? ''}`;
		} else if (call.endsWith('<unfinished ...>')) {
			const name = /^([a-zA-Z_][a-zA-Z0-9_]*)\(/.exec(call)?.[1];
			if (!name || pending.has(pid)) return 'audit-incomplete';
			pending.set(pid, { name, prefix: call.slice(0, -'<unfinished ...>'.length) });
			continue;
		}
		const name = /^([a-zA-Z_][a-zA-Z0-9_]*)\(/.exec(call)?.[1];
		if (!name || !/ = (?:-?\d+|\?)/.test(call)) return 'audit-incomplete';
		calls += 1;
		const error = / = -1 ([A-Z][A-Z0-9_]*)(?: \([^)]*\))?$/.exec(call)?.[1];
		if (BLOCKED_ASYNC.has(name) && error !== 'ENOSYS') return 'audit-incomplete';
		if (name === 'openat2' && error) return 'audit-incomplete';
		if (isWriteAttempt(name, call)) {
			if (/ = \?/.test(call) || (/ = -1\b/.test(call) && !error)) return 'audit-incomplete';
			// Attempts that failed because the target is missing or already there changed nothing: compilers
			// retry a create after making parent directories, and corepack creates its existing home.
			const benign = error === 'EINTR' || error === 'EAGAIN' || error === 'ENOENT' ||
				(error === 'EEXIST' && (name === 'mkdir' || name === 'mkdirat'));
			if (error && !benign) denied = true;
		}
	}
	if (!calls || pending.size) return 'audit-incomplete';
	return denied ? 'denied-write' : null;
}
