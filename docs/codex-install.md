# Install the pinned Codex CLI

How to put a qualified Codex pair on Ubuntu, or on Ubuntu running under WSL2, so the model-usage governor can hash it and launch it. The engine does not download or install Codex. The stock shell only previews a pin. A live route needs a trusted host that passes absolute paths into `createNativeCodexCli`, as described in [`host/implementation-routes.md`](../host/implementation-routes.md).

This route accepts Codex `0.178.0` only. The `codex` binary must be built from the patched tree that writes `CODEX_PILOT_MODEL_OBSERVATIONS`. The published `@openai/codex@0.178.0` package, the `https://chatgpt.com/codex/install.sh` installer, and the GitHub musl archive omit that hook. `codex --version` still prints `codex-cli 0.178.0` for those builds, so the version line alone is not identification.

## Before you start

- Ubuntu, or Ubuntu on WSL2, x86-64. WSL1 cannot create the user namespaces or the delegated cgroup this launch uses.
- Linux Node.js `>= 22.18.0` on `PATH`. The launch gate calls `process.execve`. A Windows `node.exe` under `/mnt/c` cannot be that binary.
- The patched Codex `0.178.0` source tree, or a copy of the debug `codex` and `codex-code-mode-host` pair built from it. The tree's `codex-rs/rust-toolchain.toml` selects Rust `1.99.1`. The workspace version in `codex-rs/Cargo.toml` is `0.178.0`.
- A dedicated API key in a host environment variable whose name matches `CODEX_[A-Z0-9_]+`, such as `CODEX_API_KEY`. Pass the variable name to the runtime. Leave the secret out of configuration files.

Keep the checkout, both binaries, the artifact directory, and the governor state directory on the Linux filesystem (`/home/...`). DrvFs (`/mnt/c`, `/mnt/d`) does not provide the Unix sockets or the file modes the runtime checks.

## 1. Install the host packages

```bash
sudo apt-get update
sudo apt-get install -y bubblewrap iproute2 ca-certificates libssl3 zlib1g libbz2-1.0 libzstd1
```

The governor invokes `/usr/bin/bwrap`, `/usr/sbin/ip`, and `/etc/ssl/certs/ca-certificates.crt` by those paths. The qualified debug `codex` is a dynamic binary. On Ubuntu it loads `libssl.so.3`, `libcrypto.so.3`, `libbz2.so.1.0`, `libz.so.1`, and `libzstd.so.1` through `/lib64/ld-linux-x86-64.so.2`.

Confirm the isolation probe the runtime uses:

```bash
/usr/bin/bwrap --unshare-all --die-with-parent --new-session \
  --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 \
  --proc /proc --dev /dev -- /usr/bin/true
```

On Ubuntu 24.04 and later, AppArmor can block that unprivileged user namespace. Install the distro `bubblewrap` package so its AppArmor profile loads. If the probe still reports a namespace error, set `kernel.apparmor_restrict_unprivileged_userns=0` and run the probe again.

Confirm a user systemd instance. `systemctl --user is-system-running` should print `running` or `degraded`. The rehearsal and a writable cgroup leaf depend on `systemd-run --user -p Delegate=yes`.

## 2. Install the patched pair

Copy a known debug pair onto a machine whose glibc can load it:

```bash
install -d -m 700 "$HOME/.local/share/agent-sdlc/codex"
install -m 755 /path/to/debug/codex "$HOME/.local/share/agent-sdlc/codex/codex"
install -m 755 /path/to/debug/codex-code-mode-host \
  "$HOME/.local/share/agent-sdlc/codex/codex-code-mode-host"
```

`install` copies the bytes and clears group and world write. A cargo debug directory is often mode `775`, and `codex` may be hardlinked to `target/debug/deps/codex-*`. The governor rejects a group-writable or world-writable file. `chmod g-w` on either hardlink changes both.

Rebuild when that copy does not start. From the patched tree:

```bash
cd codex-rs
cargo build -p codex-cli -p codex-code-mode-host
install -d -m 700 "$HOME/.local/share/agent-sdlc/codex"
install -m 755 target/debug/codex "$HOME/.local/share/agent-sdlc/codex/codex"
install -m 755 target/debug/codex-code-mode-host \
  "$HOME/.local/share/agent-sdlc/codex/codex-code-mode-host"
```

`cargo build` writes the debug pair: `target/debug/codex` and `target/debug/codex-code-mode-host`. A release build is a different file. Qualify it on that machine before binding its digest. An arm64 host needs its own build of this patched tree. The pair above is x86-64.

Check the installation directory:

```bash
codex="$HOME/.local/share/agent-sdlc/codex/codex"
"$codex" --version
file "$codex"
strings "$codex" | grep -F CODEX_PILOT_MODEL_OBSERVATIONS
stat -c '%a %n' "$HOME/.local/share/agent-sdlc/codex/codex" \
  "$HOME/.local/share/agent-sdlc/codex/codex-code-mode-host"
```

Expect `codex-cli 0.178.0`, a dynamic x86-64 ELF whose interpreter is `/lib64/ld-linux-x86-64.so.2`, a match on `CODEX_PILOT_MODEL_OBSERVATIONS`, and mode `755` or stricter on both files. Point `SDLC_TEST_CODEX_INSTALLATION` at the directory that contains both names. Pass the ELF paths to the runtime. The pnpm `codex` shim is a shell script and, under WSL, can hand off to `node.exe`.

## 3. Extra steps for Ubuntu on WSL2

In `/etc/wsl.conf`:

```ini
[boot]
systemd=true
```

Run `wsl --shutdown` from Windows, open the distro again, and repeat the systemd checks in step 1.

Use the Linux Node binary from inside the distro. `command -v node` should resolve under `/usr` or your Linux home, and `node -p "typeof process.execve"` should print `function`. If `systemd-run --user` cannot reach the bus, set `XDG_RUNTIME_DIR=/run/user/$(id -u)`.

A Windows user environment variable is visible to Linux only when `WSLENV` forwards it. Export the `CODEX_*` slot in the Linux process that launches the route.

`wsl --shutdown` changes the kernel boot id. A cgroup identity from before that shutdown no longer matches.

## 4. Qualify this machine

The runtime digest covers the absolute paths and the hashes of the two binaries, the CA bundle, Node, `/usr/bin/bwrap`, and `/usr/sbin/ip`. Copying a qualified policy file from another machine does not carry the pin. Measure the digest here.

Create a private artifact directory and run the measurement inside a delegated user service:

```bash
artifact=$(mktemp -d -p "$(realpath "$HOME")" sdlc-codex-artifacts-XXXXXX)
chmod 700 "$artifact"
artifact=$(realpath "$artifact")
systemd-run --user --wait --pipe --collect \
  -p Delegate=yes -p UMask=0077 --working-directory="$PWD" \
  /usr/bin/env -i PATH="/usr/bin:/bin:$HOME/.local/share/pnpm" \
  HOME="$HOME" \
  SDLC_CODEX_INSTALLATION="$HOME/.local/share/agent-sdlc/codex" \
  SDLC_CODEX_ARTIFACT_ROOT="$artifact" \
  "$(readlink -f "$(command -v node)")" --input-type=module <<'EOF'
import fs from 'node:fs';
import { inspectCodexInstallation } from '@evelbulgroz/model-usage-govenor';
const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8').trim();
if (!cgroup.startsWith('0::/')) throw new Error('Expected a cgroup v2 line');
const install = process.env.SDLC_CODEX_INSTALLATION;
const measurement = inspectCodexInstallation({
  binary: `${install}/codex`,
  companion: `${install}/codex-code-mode-host`,
  ca: '/etc/ssl/certs/ca-certificates.crt',
  version: '0.178.0',
  artifactRoot: process.env.SDLC_CODEX_ARTIFACT_ROOT,
  delegatedRoot: `/sys/fs/cgroup${cgroup.slice(3)}`,
  credentialEnv: 'CODEX_API_KEY',
});
console.log(JSON.stringify(measurement));
EOF
```

Run that command from this package root so Node can resolve `@evelbulgroz/model-usage-govenor`. `inspectCodexInstallation` hashes the pair and runs the Bubblewrap probe. It does not call OpenAI. `credentialAvailable` is true only when `CODEX_API_KEY` is present in that process. The `systemd-run` line above omits the key on purpose. Export the slot in the service environment before a live dispatch.

Bind `digest` into the operator base policy and into `expectedPolicyDigest` on `createNativeCodexCli`. A later binary, path, Node, Bubblewrap, `ip`, or CA change produces a different digest and fails admission. Local policy overlays cannot enable the CLI route. The bundled governor policy leaves it disabled until that base policy admits the measured digest.

The offline rehearsal uses the same directory and a delegated unit. From the package root:

```bash
systemd-run --user --wait --pipe --collect \
  --unit="sdlc-native-rehearsal-$(date +%s)-$$" \
  -p Delegate=yes -p UMask=0077 -p RuntimeMaxSec=180 --working-directory="$PWD" \
  /usr/bin/env -i PATH=/usr/bin:/bin \
  SDLC_TEST_CODEX_INSTALLATION="$HOME/.local/share/agent-sdlc/codex" \
  SDLC_TEST_PNPM_DISTRIBUTION="$SDLC_TEST_PNPM_DISTRIBUTION" \
  "$(readlink -f "$(command -v node)")" --test \
  --test-name-pattern='preflight \(native-codex(-qa|-recovery)?\)' \
  workflow/qualify-frozen-route.spec.mjs
```

`SDLC_TEST_PNPM_DISTRIBUTION` is the absolute path of a trusted Linux pnpm distribution, used by the pinned check runners. The rehearsal is the offline loopback. It does not authorize a paid run.

## 5. Invoke the route

The stock `agent-sdlc shell start --implementation-route` command does not launch this binary. It stops with `IMPLEMENTATION_ROUTE_DISPATCH_DISABLED`. Run the same shell arguments through `createNativeCodexCli`. The launcher, brief confirmation, approval reply, and authorization reply are in [`cli/README.md`](../cli/README.md#opt-in-codex-implementation-route). Bind the digest from step 4 as `expectedPolicyDigest` and as the host route's `runtimeDigest`.
