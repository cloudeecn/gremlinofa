# GremlinOFA Node WebSocket Server

The full backend — agentic loop, storage, encryption, API clients, tools, VFS — running as a standalone Node.js process. Your browser connects over WebSocket and becomes a thin client.

## Build

From the project root:

```bash
npm run build:server
# Output: dist/server/ — self-contained, rsync-able
```

The build produces a ready-to-deploy directory:

```
dist/server/
├── server.js                        # Bundled server (~8MB)
├── emscripten-module.wasm           # QuickJS, the javascript tool's default engine
├── jshost/host.js                   # V8 engine host for the javascript tool (own CommonJS bundle)
├── jshost/launcher.js               # Jail launcher for v8-jail: locks itself down, then execs the host
├── jshost/tracer.js                 # Startup tracer for v8-jail: lists the files node opens, so the jail can too
├── jshost/empty-openssl.cnf         # Empty OpenSSL config a jailed host starts with (it can't read the system's)
├── jshost/package.json              # Marks the jshost bundles CommonJS
├── jail-root/                       # Empty dir the jail builds its read-only root on
├── package.json                     # Runtime deps (better-sqlite3, the agent SDKs; isolated-vm and koffi optional)
├── .env.example                     # Configuration template
├── gremlinofa-server.service        # systemd service file (single instance)
├── gremlinofa-server@.service       # systemd template unit (multi-instance)
└── gremlinofa-server.initd          # Alpine Linux OpenRC init
```

## Run

```bash
node dist/server/server.js
```

Or via npm script:

```bash
npm run start:server
```

Options:

```
--instance-env <path>  Load environment from <path> instead of ./.env
-h, --help             Show usage and exit
```

## Configuration

By default the server reads a `.env` file from the working directory if present. Pass `--instance-env <path>` to load a specific file instead — the working-directory `.env` is then ignored, and a missing or unreadable file is a hard startup error (the implicit `.env` stays optional). Either way, explicit environment variables take precedence over env-file values, so systemd `EnvironmentFile` or shell exports always win.

With `--instance-env`, relative `STORAGE_PATH`, `VFS_BASE_PATH`, `CLAUDE_AGENT_SESSION_DIR` and `AGY_SESSION_DIR` values resolve against the env file's directory instead of the working directory. The env file _is_ the instance: drop a copy of `.env.example` into a directory, point the server at it from anywhere, and the data lands next to it.

Why not `--env-file`? Node claims that flag for itself — current Node even grabs it when it comes _after_ the script path, with its own parsing dialect and its own missing-file error. We picked a name Node won't fight over.

Configuration variables:

| Variable              | Default                                | Description                                                 |
| --------------------- | -------------------------------------- | ----------------------------------------------------------- |
| `PORT`                | `3100`                                 | WebSocket listen port                                       |
| `HOST`                | `127.0.0.1`                            | Bind address                                                |
| `STORAGE_PATH`        | `./data/gremlin.db`                    | SQLite database file                                        |
| `VFS_MODE`            | `filesystem`                           | `filesystem` (real files) or `encrypted` (blobs)            |
| `VFS_BASE_PATH`       | `./data/vfs`                           | Base directory for filesystem VFS                           |
| `AGY_SESSION_DIR`     | `<dirname(STORAGE_PATH)>/agy-sessions` | Workspace parent for the `agy` provider                     |
| `AGY_IDLE_TIMEOUT_MS` | `3600000`                              | Idle timeout before closing a pooled `agy acp` process (ms) |
| `AGY_MAX_PROCESSES`   | `8`                                    | Maximum live pooled `agy acp` processes before LRU eviction |

See `deploy/.env.example` for the rest (`VFS_FOLLOW_SYMLINKS`, `VFS_EXTRA_ROOTS`, `CLAUDE_AGENT_SESSION_DIR`). Set `AGY_DEBUG=1` to log raw `agy acp` JSON-RPC traffic (off by default — carries conversation content). The javascript tool's `JS_*` settings have their own table under [JavaScript tool: V8 engines](#javascript-tool-v8-engines).

> **Deploy this for yourself.** Server mode is single-tenant — there's no per-user authz here. With the default `VFS_MODE=filesystem`, your AI's files (and their paths) live **unencrypted** on disk: great for `ls`/`grep`/vim, but readable by anyone with disk access. Run it on hardware you trust, and put TLS + auth in front via a reverse proxy. (`VFS_MODE=encrypted` stores blobs instead if you want the files opaque at rest.)

## Deploy

`dist/server/` is self-contained — rsync it to the target and `npm install` for the native bindings:

### Quick Deploy

```bash
rsync -a dist/server/ you@server:/opt/gremlinofa-server/
ssh you@server 'cd /opt/gremlinofa-server && cp .env.example .env && npm install && node server.js'
```

For repeat deploys, `npm run deploy:server` does the build, the rsync, and the `npm install` in one go. Your `.env`, `data/` and `node_modules/` on the target are left alone. See "Deploy Script" in the [main README](../../README.md#deploy-script).

### systemd (Debian, Ubuntu, RHEL, etc.)

```bash
# Create user
sudo useradd -r -s /bin/false gremlinofa

# Deploy
sudo rsync -a dist/server/ /opt/gremlinofa-server/
sudo chown -R gremlinofa:gremlinofa /opt/gremlinofa-server
cd /opt/gremlinofa-server
sudo -u gremlinofa cp .env.example .env
# Edit .env as needed
sudo -u gremlinofa npm install

# Install and enable service
sudo cp gremlinofa-server.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable gremlinofa-server
sudo systemctl start gremlinofa-server

# Check status
sudo systemctl status gremlinofa-server
sudo journalctl -u gremlinofa-server -f
```

### Alpine Linux (OpenRC)

```bash
# Create user
adduser -S -D -H -h /opt/gremlinofa-server gremlinofa

# Deploy
rsync -a dist/server/ /opt/gremlinofa-server/
chown -R gremlinofa:gremlinofa /opt/gremlinofa-server
cd /opt/gremlinofa-server
su -s /bin/sh gremlinofa -c 'cp .env.example .env'
# Edit .env as needed
su -s /bin/sh gremlinofa -c 'npm install'

# Install init script
cp gremlinofa-server.initd /etc/init.d/gremlinofa-server
chmod +x /etc/init.d/gremlinofa-server
rc-update add gremlinofa-server default
rc-service gremlinofa-server start
```

### Multi-Instance

Same bundle, N gremlins, zero shared state — each instance is just a process with its own env file, data directory, port, and OS user. Deploy the code once to `/opt/gremlinofa-server`, then stamp out instances under `/var/lib/gremlinofa/<name>/`.

**systemd** — use the template unit:

```bash
# Per-instance user + directory
sudo useradd -r -U -s /bin/false gremlinofa-alice
sudo mkdir -p /var/lib/gremlinofa/alice
sudo cp /opt/gremlinofa-server/.env.example /var/lib/gremlinofa/alice/.env
# Edit the .env — a distinct PORT per instance is the one non-negotiable
sudo chown -R gremlinofa-alice:gremlinofa-alice /var/lib/gremlinofa/alice

# Install the template once, then enable per instance
sudo cp /opt/gremlinofa-server/gremlinofa-server@.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gremlinofa-server@alice

sudo journalctl -u gremlinofa-server@alice -f
```

Relative paths in the env file resolve against `/var/lib/gremlinofa/alice/`, so the default `STORAGE_PATH=./data/gremlin.db` puts each instance's database in its own directory without editing paths. The template assumes `gremlinofa-<instance>` users; override `User=`/`Group=` with `systemctl edit gremlinofa-server@alice` if you name yours differently.

**OpenRC** — symlink the init script and give the symlink its own conf.d file:

```bash
ln -s gremlinofa-server /etc/init.d/gremlinofa-server.alice
cat > /etc/conf.d/gremlinofa-server.alice <<'EOF'
GREMLINOFA_ENVFILE=/var/lib/gremlinofa/alice/.env
GREMLINOFA_USER=gremlinofa-alice
GREMLINOFA_GROUP=gremlinofa-alice
EOF
rc-update add gremlinofa-server.alice default
rc-service gremlinofa-server.alice start
```

Honest warnings:

- Two instances sharing a `STORAGE_PATH` is on you — there's no lock detection, and SQLite corruption is a lousy way to find out.
- A duplicate `PORT` dies loudly with `EADDRINUSE` at startup and systemd restart-loops it. That's the alarm working, not a bug.
- The claude-agent provider needs each instance's user to have a writable `$HOME` with `claude setup-token` done — and the unit's `ProtectHome=true` blocks home access, same caveat as the single-instance unit.
- Same story for the agy provider: the instance's user needs a writable `$HOME` where `agy` is already signed in, since agy keeps both its login and its conversations under `~/.gemini`.

## JavaScript tool: V8 engines

QuickJS, the javascript tool's default engine, needs nothing from you. The three V8 engines (`v8-jail`, `v8-isolate`, `v8-unsandboxed`; what each one costs is in the [main README](../../README.md#agentic-tools-)) run user code in a separate engine host process, and what they need depends on the engine. Each project picks its engine in its javascript tool settings, and that page shows what this server supports, layer by layer, with the reason and fix for anything missing. This section is the same material, minus the clicking.

The server probes every V8 engine in the background at startup. After changing something below, hit **Re-check** in the engine settings and it probes again.

### Requirements

| Need                                | For                                                                                                                                                                                                                                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node 22 or 24 (LTS)                 | Every V8 engine. `isolated-vm` needs Node 22 or newer, and its prebuilt binaries cover the even-numbered releases only: odd ones compile from source and break its ABI often                                                                                                                           |
| `isolated-vm` (optional dependency) | `v8-isolate`, and the V8 isolate layer of `v8-jail`. Without it `v8-isolate` is unsupported and `v8-jail` runs `node:vm` inside the sandbox, with that layer off. Prebuilt for Linux x64 and arm64 (glibc and musl), macOS arm64 and Windows x64; anything else needs python3, make and a C++ compiler |
| `koffi` (optional dependency)       | `v8-jail`: the jail launcher calls Landlock, seccomp and the capability drop through it. Prebuilt for Linux x64 and arm64, glibc and musl, so nothing compiles. The server itself never loads it                                                                                                       |
| Linux on x86_64 or arm64            | `v8-jail`. The seccomp filter has syscall tables for those two only                                                                                                                                                                                                                                    |
| util-linux's `unshare` on `PATH`    | The jail's namespace layer. busybox's `unshare` (Alpine's default) lacks `--cgroup`; the probe tells them apart                                                                                                                                                                                        |
| systemd                             | The jail's cgroup layer: the shipped units (below), or a systemd user manager for a server you run as a user service                                                                                                                                                                                   |
| Linux 5.6+, ptrace on its own child | The jail's startup trace (below). Without it the jail still works and reads `/usr`, `/lib` and the usual `/etc` files instead; the engine settings say why there was no trace                                                                                                                          |

`v8-unsandboxed` needs none of the optional parts, which is the only nice thing to say about it. Both native packages are `optionalDependencies` in the deployed `package.json`, so a failed build doesn't take the server down; `npm install` in the server dir again once the toolchain is there.

Live-tested so far on Linux x86_64 with glibc and Node 22 (plus Ubuntu's own Node 18 for the jail's file view and the startup trace). arm64, musl and Node 24 have prebuilds and unit tests but no live run yet.

### Configuration

| Variable                      | Default                       | Description                                                                                                                                                                                            |
| ----------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `JS_V8_MEMORY_MB`             | `512`                         | Heap limit of one run on any V8 engine, in whole MB (at least 16). Also sizes the engine host's memory budget: 256 MB plus twice this per run in flight; past it, the runs in flight end out of memory |
| `JS_JAIL_MEMORY_MB`           | `768`                         | `memory.max` of each jailed engine host's cgroup, in whole MB (at least 64). Keep it above `JS_V8_MEMORY_MB`. Cgroup layer only                                                                        |
| `JS_JAIL_CPUS`                | `2`                           | CPU cap of each jailed engine host. Fractions work (`0.5` is half a CPU, at least `0.01`). Cgroup layer only                                                                                           |
| `JS_JAIL_UID` / `JS_JAIL_GID` | `65534`                       | User and group a jailed engine host runs as when the server runs as root (the separate-UID layer). Never 0. Ignored when the server isn't root                                                         |
| `JS_JAIL_ROOT`                | `jail-root` next to `jshost/` | The empty staging dir (below). Relative values resolve against the env file's directory with `--instance-env`, like the data paths                                                                     |

The engine itself is a per-project tool option, not server config.

### systemd units

Both shipped units carry two lines for the cgroup layer:

```ini
Delegate=memory pids cpu
DelegateSubgroup=server
```

systemd hands the server its unit's cgroup and starts it in a `server` subgroup. The server then turns the memory, pids and cpu controllers on for the unit's children on first use and gives each jailed engine host a cgroup of its own beside itself (`jail/<id>`), with `JS_JAIL_MEMORY_MB`, 64 tasks and `JS_JAIL_CPUS` as caps. Stopping a host kills its whole cgroup (`cgroup.kill`, or freeze and kill on kernels before 5.14), so nothing a host started outlives it.

Installed the unit before these lines existed? Copy the new one over (or put both lines in a drop-in with `systemctl edit`), then `systemctl daemon-reload` and restart.

**systemd older than 254** (`systemctl --version`; Debian 12, Ubuntu 22.04 and RHEL 9 all qualify) doesn't know `DelegateSubgroup=`: it logs a warning, ignores the line and runs the server in the unit's own cgroup, where cgroup v2 won't let it make limited children. The engine settings spot this and show the fix: keep `Delegate=`, delete the `DelegateSubgroup=` line, and put a shell in front of the server that moves itself into a `server` subgroup:

```ini
ExecStart=/bin/sh -c 'cg=/sys/fs/cgroup$(sed -n "s/^0:://p" /proc/self/cgroup); mkdir -p "$cg/server" && echo 0 > "$cg/server/cgroup.procs" && exec /usr/bin/node /opt/gremlinofa-server/server.js'
```

For the template unit, `--instance-env /var/lib/gremlinofa/%i/.env` goes after `server.js`, inside the quotes. Delete the line rather than keep both: on a newer systemd the pair nests a second `server` inside the first.

The rest of the units' hardening (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `ReadWritePaths`) gets along with the jail in our tests (run under a systemd user manager; a run under the system manager as root is still to do). Three settings you might add don't: `RestrictNamespaces=` turns the namespace layer off, `ProtectControlGroups=` the cgroup layer, and `MemoryDenyWriteExecute=` stops Node from starting at all (V8's JIT writes code).

Running it as a systemd user service instead of the shipped system units? It gets the cgroup layer through `systemd-run --user --scope` (it needs `XDG_RUNTIME_DIR`; `loginctl enable-linger <user>` keeps the user manager up without a login).

### OpenRC

The init script works as is, minus the cgroup layer: OpenRC doesn't delegate a cgroup to the service's user, so the engine settings show that layer off. `JS_JAIL_MEMORY_MB` and `JS_JAIL_CPUS` don't apply. What still bounds a jailed host's memory: the `JS_V8_MEMORY_MB` heap limit per run, the host's own memory watchdog (the budget above) and an `oom_score_adj` of 1000, so the kernel's OOM killer picks the host before the server.

What to expect from the rest: the V8 isolate and seccomp; Landlock where the kernel has it enabled (Alpine's `lsm=` list decides); namespaces once util-linux's `unshare` is installed (busybox's won't do). No separate UID: the script runs the server as the `gremlinofa` user, and that layer needs root. Honest status: the jail hasn't had a live run on Alpine / musl yet, only prebuilds and unit tests.

### The jail-root staging dir

The namespace layer mounts a small tmpfs on an empty dir and builds the jail's read-only root inside it. The mount exists only in the jail's own mount namespace, so the dir stays empty on disk. The build ships it as `dist/server/jail-root/`, and the deploy sync carries it along. The server creates it at startup if it's missing and its parent is writable, which `/opt/gremlinofa-server` isn't for the template unit (`ProtectSystem=strict`), so there it has to ship, and it does. `JS_JAIL_ROOT` points elsewhere: an empty dir that isn't inside one the jail reads (`jshost/`, the native packages, `/usr` other than `/usr/local`, the lib dirs). A dir that won't do turns the namespace layer off, with the reason in the engine settings.

### What the jail reads

The jail's file view is one list, shared by the namespace root and Landlock. The base is every dir in `/usr` except `/usr/local`, `/lib` (plus `/lib32`, `/lib64` and `/libx32` where they exist) and the loader cache; the base takes nothing from `/var`, `/opt`, `/usr/local` or any home, and no other `/etc`. On top of it come the engine's own code, its two native packages and the node binary, from wherever they're installed (`/opt/gremlinofa-server` for the units here; `/usr/local` or a home for an official tarball or nvm), and the handful of files the startup trace below asks for, which can sit anywhere outside the paths the server keeps secret. A `/usr` entry that's a link out of `/usr` (Fedora's `/usr/tmp → ../var/tmp`), back to `/usr` itself (an old `/usr/X11R6 → .`) or into `/usr/local` doesn't count. All of `/usr` rather than just its lib dirs because distro builds of Node (Debian's and Ubuntu's `nodejs` package) load chunks of themselves from `/usr/share/nodejs` and die at startup without them, with `Cannot load externalized builtin` and a native stack trace. That was a real bug report, and the fix ships with a test that runs Ubuntu's own `/usr/bin/node` inside the jail's root.

**The startup trace.** Anything else your node opens at startup gets found by watching, not by guessing. When the server probes the sandbox, it runs its own node once, outside the jail, on a fixed script (no user code) under a tracer: a seccomp filter that reports every path node opens, stats, execs or reads a link of. Files outside the list above get added to the jail, one by one, never whole dirs, at most 256. Anything inside the data dir, the env file, the server user's home, the install itself or another path the server keeps secret is refused, not added, and the engine settings name it. The probe's notes say what the trace added (on a stock Node 22: nothing). It costs the probe 125–200 ms, once.

The tracer needs Linux 5.6 and ptrace access to its own child process. Yama's `ptrace_scope` 2 or 3, a kernel older than 5.6, or a container whose seccomp profile blocks it turn it off. Docker's default profile most likely does (as we read it, `pidfd_getfd` needs `CAP_SYS_PTRACE` there; not confirmed in a real container yet). Without a trace the jail reads the usual `/etc` files instead (the loader cache, musl's files, `/etc/localtime`), and the settings say why there was no trace. A missing `jshost/tracer.js` lands there too.

**Local time has to match; locales don't.** QuickJS, the default engine, follows the server's time zone, so the probe checks that the jail computes the same UTC offsets as the server, and treats a mismatch like a host that didn't start (next paragraph). QuickJS has no `Intl` at all, so locale data inside the jail gets no such care: if `toLocaleString` comes out plain in the jail, V8 is just matching QuickJS.

**If the engine host still can't start inside that view**, `v8-jail` is unsupported, with the host's own error line (or the two sets of UTC offsets) as the reason. That's a gap in our file list, not your setup: please report it with that line. The probe doesn't retry without namespaces and Landlock: a file missing from our list is ours to fix, not a reason to drop layers.

### Docker and other containers that can't nest

`v8-jail` is built to run in a stock Docker container, with fewer layers:

| Layer                      | Inside a default Docker container                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| V8 isolate                 | On when `isolated-vm` loads                                                                                          |
| Seccomp                    | On: Docker's default profile allows `seccomp` and `prctl`                                                            |
| Landlock                   | On when the host kernel has it (5.13+, listed in `lsm=`); Docker's default profile allows the `landlock_*` syscalls  |
| Separate UID               | On when the server runs as root in the container and its data dir and env file are closed to `JS_JAIL_UID`           |
| Namespaces, read-only root | Off: Docker keeps namespace creation and `mount` for `CAP_SYS_ADMIN`                                                 |
| Cgroup                     | Off: the container's cgroup is read-only from inside. The container's own memory limit caps server and host together |

That's isolate + Landlock + seccomp (+ separate UID as root): the engine host reads its own code, `/usr` (minus `/usr/local`) and `/lib`, and can't open sockets, run programs, start processes, create namespaces or signal the server. The container wall protects the machine; the jail keeps model-written code away from the server's secrets in the same container. For the separate UID, keep the data dir mode 700 and the env file mode 600 under the server's user (a fresh Docker volume is often 755); the engine settings name the path that's still open.

What namespaces add: the seccomp list and Landlock cover what we thought of, while namespaces cover by construction (no server pid to signal, no paths outside the root, no network interface). The engine settings offer them as an upgrade, with the cost. Turning them on means loosening the container itself: a seccomp profile that lets the container create namespaces and mount (the jail needs `unshare`, `mount`, `umount2`, `pivot_root` and `sethostname`, which Docker's default profile denies without `CAP_SYS_ADMIN`; `clone` needs no change, since util-linux's `unshare` makes the namespaces with `unshare(2)` and then forks plainly), plus an AppArmor profile that allows `mount`, or `apparmor=unconfined`. The blunt version, `--security-opt seccomp=unconfined --security-opt apparmor=unconfined`, drops Docker's filter entirely. Either way a compromised server could then create user namespaces too and reach the kernel surface they expose. The jail shuts that door for its own host before any user code runs; nothing shuts it for the server. Pick the wall that matters more to you. The host kernel has to allow unprivileged user namespaces as well (see Namespaces off below). Honest status: the chain has run under Docker's namespace rules in tests, not in a real Docker container yet.

LXC and Incus containers nest with `security.nesting=true` (Proxmox calls it the nesting feature).

### Common unsupported reasons

The engine settings show the full text; the short version:

| The settings say                                                            | Fix                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runs only in server mode                                                    | The app is in browser-only mode. Run this server and point the app at it                                                                                                                                                               |
| `isolated-vm` / `koffi` isn't installed, or couldn't load                   | `npm install` in the server dir (Node 22 or 24 for the prebuilds)                                                                                                                                                                      |
| Node is too old                                                             | Node 22 or 24 LTS                                                                                                                                                                                                                      |
| `NODE_MODULE_VERSION` mismatch                                              | Node was upgraded after the install: `npm rebuild isolated-vm`                                                                                                                                                                         |
| Not Linux, or not x86_64 / arm64                                            | Run the server on Linux x86_64 or arm64 (a VM or container counts), or pick `v8-isolate`                                                                                                                                               |
| The engine host bundle, or a file of the sandbox launcher, is missing       | Partial deploy: `npm run build:server` and ship the whole `dist/server/`                                                                                                                                                               |
| The sandbox would expose too much: … holds the data dir (env file, home, …) | A dir the jail reads (`jshost/`, the native packages, `/usr` other than `/usr/local`, the lib dirs) holds one of the server's secrets. Move the secret out of it (`STORAGE_PATH`, the env file's path)                                 |
| The container blocks seccomp                                                | Let it use `seccomp` and `prctl` (Docker's default profile does)                                                                                                                                                                       |
| No filesystem layer                                                         | Namespaces, Landlock and the separate UID are all off; seccomp alone would leave the engine host every file the server can read. Turn on any one (below). Otherwise it's `v8-isolate` or `v8-unsandboxed` at your own risk, or QuickJS |
| The engine host didn't start inside the sandbox's file view                 | Not your setup: a gap in the jail's file list (see What the jail reads). Please report it with the line it shows                                                                                                                       |
| A bug in the sandbox                                                        | Not your setup. Please report it with the reason                                                                                                                                                                                       |

Off layers of a working `v8-jail`, shown in its box:

- **Namespaces off.** Install util-linux's `unshare`. If user namespaces are blocked: LXC / Incus nesting (above); on the host, `user.max_user_namespaces` above 0, `kernel.unprivileged_userns_clone=1` on older Debian kernels, and on Ubuntu 23.10 and newer an AppArmor profile that allows `userns` for node, or `kernel.apparmor_restrict_unprivileged_userns=0`. That last group opens user namespaces to every local process, kernel surface included. In Docker, see above
- **Landlock off.** `ENOSYS`: the kernel is older than 5.13 or built without it. `EOPNOTSUPP`: built in but off at boot, so add `landlock` to the host's `lsm=` kernel parameter (keep the existing entries) and reboot the host. `EPERM`: the container's seccomp profile blocks it; a newer Docker's default profile allows the `landlock_*` calls
- **Landlock TCP / Landlock signals off.** Landlock is on but the kernel's version of it is too old: TCP rules need Linux 6.7, the signal scope 6.12, and most LTS kernels (5.15, 6.1, 6.8) have no signal scope. The fix is a newer host kernel; until then seccomp's socket denial and its own-pid signal rules cover the same ground
- **Cgroup off.** The shipped systemd units, systemd 254 or the shell above, or a user service. No fix under OpenRC or in Docker without systemd
- **Separate UID off.** Matters only without namespaces and Landlock: run the server as root in its container and close the data dir and env file to `JS_JAIL_UID`

## Reverse Proxy

The server speaks plain `ws://` — use a reverse proxy for TLS termination. See the main [README.md](../../README.md) for nginx/Apache/Caddy examples.

## License

Apache-2.0 — See [LICENSE](../../LICENSE)
