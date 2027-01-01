# Verification preparation

The optional `verificationPreparation` host-profile object has a required `builds` array and an optional `prerequisites` array. Both are selected by `targetPackages`, including transitive `dependsOn`. Builds run first in dependency order, followed by prerequisites in dependency order; ties are ordered by ID. IDs must be unique, dependencies must exist and be acyclic, and a build cannot depend on a prerequisite.

Each build declares `id`, `targetPackages`, `packagePath`, `argv`, `outputPathPrefixes`, and optional `dependsOn`. Builds run in the candidate worktree before every consumer verification, including repairs, resumes, integration preflight, and committed-tree verification, even when hydration is cached. Generated output prefixes are package-relative; undeclared source changes fail preparation. Execution does not expand authored-source scope.

Each prerequisite declares those same fields plus:

- `requiredOutputs`: package-relative paths inside the declared output directories.
- `runtimePaths`: a nonempty list of absolute host toolchain paths exposed read-only at the same paths in the sandbox. File-toolchain symlinks require their targets in the declared closure.
- `dependencyPaths`: repository-relative candidate dependency directories exposed read-only, including ignored directories only when explicitly declared.

- `scratchView` (optional boolean, isolated prerequisite runner only): mounts the private candidate view writable instead of read-only, for tools that write scratch files outside their declared outputs, such as a `tsc` incremental `*.tsbuildinfo` at the package root. The view is a throwaway copy: only `outputPathPrefixes` are validated and published, and writes elsewhere are discarded. Absent or false leaves the policy hash unchanged and keeps writes outside outputs a `denied-write` failure.
- `writablePaths` (optional, pinned Codex route only): repository-relative directories mounted as empty private tmpfs (64 MiB each) after the read-only dependency binds, for tool caches such as `node_modules/.vite`. Contents are never copied back. An absent or empty list leaves the policy hash unchanged.

Every `argv` must pass the host command policy: a scoped `pnpm --filter` command or an exact authorized repository script. The profile, runtime and dependency closure, ordering, and selected steps are bound to authorization; changing them requires reauthorization. Empty or absent prerequisites preserve builds-only selection and hashes. Commit a separately approved profile change to the run's base before authorizing it.

Prerequisites require Linux, `/usr/bin/bwrap`, `/usr/bin/strace`, supported seccomp filtering, unprivileged user namespaces, and tracing. The sandbox uses isolated user, PID, IPC, UTS, and network namespaces, a private candidate view, a minimal environment, and private empty writable output directories. It excludes Git administration and credential paths, including `policy.secretPaths`; hosts must explicitly declare every needed runtime and dependency path. Corepack runs offline with `COREPACK_HOME=/workspace/.corepack`; declare a candidate `.corepack` dependency directory containing the required package-manager distribution.

The write audit ignores failed attempts that changed nothing (`ENOENT`, and `EEXIST` from `mkdir`); every other failed write attempt is `denied-write`. Denied writes, missing isolation or auditing, incomplete traces, unsafe outputs, source changes, nonzero exits, timeouts, and missing required outputs fail preparation before verification. Only validated outputs are copied into the candidate worktree after a successful step. Raw command output and traces are not retained in run artifacts. Steps rerun on resume and must be idempotent.
