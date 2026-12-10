# Operations

Daemon lifecycle, remote patterns, exit codes and troubleshooting. Environment detail lives in `environment.md`.

## Daemon lifecycle

The socket defaults under the runtime directory with a temp-directory fallback, overridable per invocation or per project. The token file sits next to the socket and authenticates the handshake automatically; disabling authentication is for test environments only. Idle timeout exits the daemon when nothing uses it; auto-start spawns it on demand with bounded health checks.

## Remote patterns

Remote connections are plaintext and trusted-network only. Either run commands on the target machine, forward the port to loopback first and attach locally, or start from a local adapter. Never expose a local daemon as a cross-machine gateway. Process-id attach is local only.

## Exit codes

Zero means success. Input errors, connection failures, protocol errors, command errors and internal errors each carry a fixed code so scripts can branch on it. Waiting for a stop event that never arrives surfaces as a protocol-class timeout.

## Troubleshooting

| Signal | Meaning | Action |
|---|---|---|
| `protocol_mismatch` | daemon binary older than the client | `dap daemon stop`, then start again |
| `Cannot connect to debug daemon at <socket>` | daemon not running or socket path mismatch | `dap daemon start`, or retry with `--auto-start`; check `--socket` |
| `permission_denied` on attach sampling | Yama scope or missing capability | attach to a descendant target or hold `CAP_SYS_PTRACE`; wrapped execution needs no attach |
| `attach_failed` | target unreachable or already gone | re-probe the pid or port, then retry once |
| SDK ignores `DEBUGGER_HOST` | by design, explicit config wins | bridge explicitly through config resolution |
| high-risk capture rejected | needs both switches at once | enable the config switch and pass the explicit confirmation flag |
