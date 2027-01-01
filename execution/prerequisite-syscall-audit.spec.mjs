import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPrerequisiteTrace } from './prerequisite-syscall-audit.ts';

test('@ac AC-02 @case AC-02.1 rejects caught path and file-descriptor write failures', () => {
	for (const trace of [
		'openat(AT_FDCWD</workspace>, "outside", O_WRONLY|O_CREAT, 0666) = -1 EROFS (Read-only file system)\n',
		'write(4</workspace/source>, "x", 1) = -1 EBADF (Bad file descriptor)\n',
		'mmap(NULL, 4096, PROT_READ|PROT_WRITE, MAP_SHARED, 4</workspace/source>, 0) = -1 EACCES (Permission denied)\n',
		'ioctl(4</workspace/TCGETS2>, FS_IOC_SETFLAGS, 0x7ffc0000) = -1 EPERM (Operation not permitted)\n',
		'ioctl(4</workspace/x, TCGETS2, y>, FS_IOC_SETFLAGS, 0x7ffc0000) = -1 EPERM (Operation not permitted)\n',
	]) assert.equal(inspectPrerequisiteTrace(trace), 'denied-write');
});

test('@ac AC-02 @case AC-02.1 handles interleaved unfinished and resumed writes', () => {
	const trace = [
		'[pid 12] write(4</workspace/source>, "x", 1 <unfinished ...>',
		'[pid 13] openat(AT_FDCWD, "/missing", O_RDONLY) = -1 ENOENT (No such file or directory)',
		'[pid 12] <... write resumed>) = -1 EBADF (Bad file descriptor)',
		'',
	].join('\n');
	assert.equal(inspectPrerequisiteTrace(trace), 'denied-write');
	assert.equal(inspectPrerequisiteTrace(trace.replaceAll('[pid 12] ', '12 ').replaceAll('[pid 13] ', '13 ')), 'denied-write');
});

test('@ac AC-02 @case AC-02.4 rejects truncated, malformed, missing or unauditable traces', () => {
	for (const trace of [
		'', '[pid 12] write(3, "x", 1 <unfinished ...>\n',
		'[pid 12] <... write resumed>) = 1\n', 'strace: Process 12 detached\n',
		'io_uring_setup(1, NULL) = 4\n', 'io_submit(1, 1, NULL) = 1\n',
		'openat2(AT_FDCWD, "/workspace/hidden", 0x1234, 24) = -1 EFAULT (Bad address)\n',
	]) assert.equal(inspectPrerequisiteTrace(trace), 'audit-incomplete');
});

test('@ac AC-01 @case AC-01.2 accepts ordinary reads, successful output writes and blocked async setup', () => {
	const trace = [
		'openat(AT_FDCWD</workspace>, "missing", O_RDONLY) = -1 ENOENT (No such file or directory)',
		'ioctl(1</dev/null<char 1:3>>, TCGETS2, 0x7ffc0000) = -1 ENOTTY (Inappropriate ioctl for device)',
		'ioctl(2<UNIX-STREAM:[123->456]>, TCGETS2, 0x7ffc0000) = -1 ENOTTY (Inappropriate ioctl for device)',
		'io_uring_setup(256, NULL) = -1 ENOSYS (Function not implemented)',
		'write(4</workspace/generated/output>, "x", 1) = 1',
		'',
	].join('\n');
	assert.equal(inspectPrerequisiteTrace(trace), null);
});

test('@ac AC-02 @case AC-02.6 accepts failed writes that changed nothing and unnamed socket terminal queries', () => {
	const trace = [
		'openat(AT_FDCWD</workspace/pkg>, "/workspace/pkg/dist/a/b.js", O_WRONLY|O_CREAT|O_TRUNC, 0666) = -1 ENOENT (No such file or directory)',
		'mkdir("/workspace/.corepack", 0777) = -1 EEXIST (File exists)',
		'ioctl(1<UNIX-STREAM:[3052778]>, TIOCGWINSZ, 0x7ffde2370200) = -1 ENOTTY (Inappropriate ioctl for device)',
		'write(1</dev/null<char 1:3>>, "x", 1) = 1',
		'',
	].join('\n');
	assert.equal(inspectPrerequisiteTrace(trace), null);
	assert.equal(inspectPrerequisiteTrace('openat(AT_FDCWD</workspace>, "x", O_WRONLY|O_CREAT, 0666) = -1 EEXIST (File exists)\n'), 'denied-write');
});
