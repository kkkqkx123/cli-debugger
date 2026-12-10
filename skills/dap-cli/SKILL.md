---
name: dap-cli
description: Drive debugging and performance sampling through the dap command line: session, execution, breakpoint, inspection, daemon await and output commands plus perf runs. Load when the task needs concrete dap command syntax. Live-session methodology lives in debug-service; environment setup lives in dap-setup; programmatic use lives in cli-debugger-sdk.
compatibility: Requires the `dap` executable on PATH and Node.js >= 22.
---

# DAP CLI Skill

Command syntax for daily debugging. Methodology (order, watermarks, failure classes) lives in `debug-service`; environment and daemon lifecycle lives in `dap-setup`.

## When to use

- Concretely spell a `dap` invocation: launch, attach, step, breakpoints, inspection, await, output.
- Choose between one-shot direct mode and persistent `--daemon` mode.
- Sample performance data with `dap perf` or render machine-readable output.

## Prerequisites

- Resolve the debugger by command name `dap`. Never synthesize an interpreter-plus-script-path prefix.
- Remote targets attach only, or forward ports to loopback first.
- Every `await` carries a timeout; the caller budget caps the backend budget.

## Quick start

One-shot direct mode, one command per result:

```
dap --host 127.0.0.1 --port 5005 threads
dap --json stack --thread-id 1
```

Persistent daemon mode, one shared session:

```
dap --daemon debug --program ./app &
dap --daemon break add main.go:10
dap --daemon continue
dap --daemon await -t 30000
dap --daemon output
dap --daemon stop
```

## Session modes

Direct mode runs one command and tears down its own session. Daemon mode keeps sessions and event buffers in a long-lived process; breakpoint plus continue plus await must share one daemon session. Custom socket and project isolation ride on global flags.

## Verb selection

- Prefer read-only verbs for state and snapshots: version, threads, stack, variables, perf sampling.
- Stateful work converges on a few verbs: breakpoint, continue, step, pause, await stop, stop session.
- Expression evaluation may execute target code; treat it as a write, never use it on read-only paths.

## Output

Text output is the default; `--json` gives one machine-readable object per result for piping. After mutating commands the CLI prints the current context automatically.

## Scripts

- `../debug-service/scripts/dap-call.mjs`: version-locked thin caller shared with `debug-service`.

## References

- `references/commands.md`: command groups, flags, perf entry points and global options.

## Examples

- `examples/cli-session.md`: read-only snapshots plus one daemon-backed breakpoint flow from the command line.
