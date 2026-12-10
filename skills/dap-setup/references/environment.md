# Environment

Install forms, runtimes, configuration layers and environment variables. Operational detail lives in `operations.md`.

## Install forms

- Global install provides the `dap` command.
- Local install is for SDK integration.
- The npx form is for development trials only, never for supervised long-lived processes.

## Runtime prerequisites

Node.js 22 or newer is mandatory. Everything else installs per feature:

| Feature | Needs pre-installed | Verify | If missing |
|---|---|---|---|
| Java debugging / JVM sampling | JDK (`jps`, `jmap`, `jstack`, `jstat`, `jcmd`, `jinfo`) | `jps` | install a JDK |
| Go debugging / profiling | Go toolchain, Delve | `go version`, `dlv version` | install Go, then Delve |
| Native debugging (lldb) | LLDB with Python bindings | `lldb --version` | install LLDB plus its Python module |
| Python debugging | `pip install debugpy`, target listens first | `pip show debugpy` | install debugpy, start target with the debug module |
| JS/TS debugging | plain Node.js, target exposes the inspector port | `node --version` | launch target with `--inspect` |
| dotnet/ruby/php debugging | running adapter first | adapter port reachable | start the adapter, then attach without launch |
| JVM heap dump / live histogram | `jattach` for some paths | perf reports tool-not-found | install `jattach` or use `jcmd`/`jmap` paths |
| Python attach sampling | `py-spy` plus ptrace permission | `py-spy --version` | wrapped execution needs no attach |
| Rust sampling | `valgrind` or `perf` (`paranoid <= 2`) | `valgrind --version` | capabilities degrade to structured refusal, not silent empty |
| Native / syscall sampling | `perf`, `strace`, `gdb` | `perf --version` | missing tools report tool-not-found |
| Flamegraph SVG rendering | `inferno` or `flamegraph.pl` | render step skips | real-render branch skips, shape assertions still run |

Platform constraints that look like agent mistakes but are not: `ptrace_scope >= 1` only lets a tracer attach to descendants or with `CAP_SYS_PTRACE`; `perf` sampling needs a permissive `paranoid` level; containers run one daemon each with the socket directory persisted.

## Configuration layers

Low to high: schema defaults, global config, project config, `DEBUGGER_*` environment, command-line or explicit arguments. Path overrides use `DEBUGGER_CONFIG_PATH`, `DEBUGGER_CACHE_PATH` and `DEBUGGER_LOG_PATH`.

## Config files

Global file `~/.config/debugger/config.toml`:

```toml
[defaults.connection]
protocol = "jdwp"
host = "127.0.0.1"
port = 5005
timeout = 30000
```

Project file `.debugger.toml` (same shape, one level shallower):

```toml
[connection]
protocol = "dlv"
host = "127.0.0.1"
port = 2345
timeout = 30000
```

Environment overrides files: `DEBUGGER_HOST`, `DEBUGGER_PORT`, `DEBUGGER_PROTOCOL`, `DEBUGGER_TIMEOUT`. Explicit command-line flags or SDK arguments beat everything above.

## Key variables

Connection takes `DEBUGGER_PROTOCOL`, `DEBUGGER_HOST`, `DEBUGGER_PORT` and `DEBUGGER_TIMEOUT`. Behavior takes `DEBUGGER_OUTPUT`, `DEBUGGER_COLOR` and `DEBUGGER_VERBOSE`. Auto-start takes `CLI_DEBUGGER_AUTO_START`. Perf endpoints and budgets take the `DEBUGGER_PERF_*` family; JMX credentials accept environment variables only and never land in files, logs or reports.
