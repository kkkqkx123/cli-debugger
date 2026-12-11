# Commands

Exact syntax. Defaults below come from the command definitions; session methodology lives in `debug-service`.

## Global flags

Accepted before the subcommand: `--session <id>`, `--daemon`, `--socket <path>`, `--project <name>`, `--auto-start`, `--source-map <remote>=<local>` (repeatable), `--json`, `--context-lines` (default `5`), and the output/view flags (`--fields`, `--filter`, `--limit`, `--quiet`, `--no-color`, `--no-redact`).

## Connection flags (debug subcommand)

These belong to `dap debug`, not the global scope:

`-H/--host` (default `127.0.0.1`), `-p/--port` (default `5005`; per-protocol presets differ: Delve `2345`, py-debug `5678`, js-debug `9229`, LLDB `12345`, dotnet `4711`, Ruby `1234`, PHP `9003`), `-t/--timeout` in ms (default `30000`).

## Sessions

```console
dap debug --program ./app            # launch, protocol inferred from extension
dap debug jdwp --attach 127.0.0.1:5005
dap debug lldb --pid 1234 --program ./app   # --program required for PID attach; local only; tracer must be an ancestor or hold CAP_SYS_PTRACE
dap sessions
dap stop [session-id]
dap restart [session-id]             # keeps breakpoints
```

`--program` may combine with `--launch-command` and `--launch-config '{"key":"value"}'`; `--no-launch` attaches without launching.

## Execution and breakpoints

```console
dap step [in|out|over] [thread-id]   # default direction over; invalid direction is rejected
dap continue [thread-id] [--to file:line[:condition]] [--timeout ms]
dap pause [thread-id]
dap break list|ls [--limit N] [--filter sub]
dap break add main.go:10 [--type line] [--condition 'i > 5'] [--hit-count 3]
dap break add 'C:\src\app.java:12'   # Windows drive letters are preserved
dap break remove|rm <id>
dap break clear
dap break enable|on <id>
dap break disable|off <id>
```

Breakpoint types: `line` (default), `exception`, `method-entry`, `method-exit`, `field-access`, `field-modify`, `class-load`, `class-unload`, `thread-start`, `thread-death`. Hit counts work on JDWP, DLV, LLDB and DAP.

## Inspection

```console
dap threads [--limit N] [--filter sub]
dap thread <id>                      # switch active thread
dap frame <index|up|down>            # switch active frame
dap context [thread-id] [-l lines]   # threads, stack, locals, breakpoints at once (there is no separate `stack` command)
dap eval <expression> [thread-id] [--frame 0]
dap inspect <variable> [thread-id] [--depth 1] [--frame 0]
dap output [-t 500] [-f]             # alias: out; -f follows until Ctrl+C
```

Inspection commands require an active session; run them under `--daemon`.

## Daemon coordination

```console
dap daemon start [--socket PATH] [--project NAME] [--idle-timeout MS]
dap daemon status                    # per-session capability table
dap daemon stop
dap --daemon await [-t 30000] [--all]  # default waits for new stop events only
```

Every `await` carries a timeout; `--all` consumes historical stop events instead. A timeout exits with code 124.

## Perf

```console
dap perf list [--group cpu]          # discover capabilities first
dap perf doctor                      # zero-sampling preflight (recommended first)
dap perf probe --jvm                 # discover candidate processes or resolve a target
dap perf run cpu.profile --pid 3421 --duration 5s
dap perf run mem.profile --pid 3421
dap perf runs list|show|rm           # stored runs
dap perf compare a.json b.json
```

Prefer `run` with a capability (see `list`); run flags are per-capability (`--duration`, `--interval`, `--top`, `--tool`, `--command`, `--file`, `--out`). Supplying a flag the capability does not declare fails fast with the supported list. Pass exactly one of `--pid`, `--port`, `--name`, `--endpoint`, `--jmx`, `--remote`. For JMX, prefer `DEBUGGER_PERF_JMX_PASSWORD` or `--jmx-password-file`; `--jmx-password` still works but warns because CLI arguments are visible to other users.