---
name: dap-setup
description: Install, configure and operate the dap debugger deployment: runtime prerequisites, TOML and environment configuration, daemon lifecycle, version probing, exit codes and remote constraints. Load when setting up an environment, diagnosing daemon or connection failures, or asking how configuration resolves. Trigger words: install, setup, config, daemon, exit codes, troubleshooting, version probe.
compatibility: Requires the `dap` executable on PATH and Node.js >= 22.
---

# DAP Setup Skill

Deploy and configure the debugger. Debugging methodology lives in `debug-service`; command syntax lives in `dap-cli`; programmatic use lives in `cli-debugger-sdk`.

## When to use

- Install the package, check runtime prerequisites, provision a machine.
- Explain or debug configuration resolution (TOML layers, environment variables, explicit arguments).
- Start, inspect or stop the daemon, fix socket, token or version-mismatch failures.
- Interpret exit codes or branch scripts on them.

## Prerequisites

- Resolve the debugger by command name `dap`. Never synthesize an interpreter-plus-script-path prefix.
- Probe with `dap version --json` before anything else; never use the runtime version as the package version.
- Prefer `../debug-service/scripts/check-env.mjs` for a minimal liveness precheck (Node + `dap version --json`).

## Quick start

```
node --version                # expect v22 or newer
dap version --json            # prints {"version":{"package":...}} on one line
dap daemon start              # start the persistent session service
dap daemon status             # per-session capability table
dap daemon stop               # leave no residue
```

## Install

- Global install provides the `dap` command; local install is for SDK integration.
- The npx form is for development trials only, never for supervised long-lived processes.
- The package is ESM-only and needs Node.js 22 or newer.

## Configure

Order from low to high: schema defaults, global config, project config, `DEBUGGER_*` environment, command-line or explicit arguments. Paths resolve through `DEBUGGER_CONFIG_PATH`, `DEBUGGER_CACHE_PATH` and `DEBUGGER_LOG_PATH`. Full variable inventory lives in `references/environment.md`.

## Operate

Daemon socket defaults under the runtime directory with a temp-directory fallback; token file sits next to the socket. Idle timeout exits the daemon when nothing uses it; auto-start spawns it on demand. Remote connections are plaintext and trusted-network only; never expose a local daemon as a cross-machine gateway.

## Scripts

- `../debug-service/scripts/check-env.mjs`: minimal liveness precheck (Node + `dap version --json`) shared with `debug-service`.
- `../debug-service/scripts/dap-call.mjs`: version-locked thin caller shared with `debug-service`.

## References

- `references/environment.md`: install forms, per-protocol runtimes, config layers, environment variables.
- `references/operations.md`: daemon lifecycle, remote patterns, exit codes, troubleshooting.

## Examples

- `examples/setup-flow.md`: from a fresh machine to the first successful version probe and daemon status.