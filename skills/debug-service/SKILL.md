---
name: debug-service
description: Use the dap debugger for live debugging sessions, read-only state snapshots and performance sampling. Load when the task needs breakpoints, stepping, variable inspection or perf data from a running target. Environment setup lives in dap-setup and command flag details live in dap-cli. Trigger words: debug, breakpoint, step, inspect, variables, perf sampling, daemon session.
compatibility: Requires the `dap` executable on PATH and Node.js >= 22.
---

# Debug Service Skill

User-facing skill for orchestrating dap debugging sessions. Protocol internals live in the repo developer guides; this skill covers when to use it, in what order, and how to classify failures.

## When to use

- Breakpoints, stepping, continue, variable inspection on a running target.
- Read-only snapshots (threads, context, variables, version, capabilities).
- One-shot performance sampling.

## Prerequisites

- The `dap` executable must be resolvable on PATH.
- Run `scripts/check-env.mjs` first. It is a minimal liveness probe (Node >= 22 and a working `dap version --json`); it does not verify per-protocol tools (JDK, Delve, debugpy, py-spy, perf, valgrind, ...) — see `dap-setup`'s environment reference for those.
- Resolve the debugger by command name `dap`. Never synthesize an interpreter-plus-script-path prefix at the call site.
- Remote targets attach only, or forward ports to loopback first. Never expose a local daemon as a cross-machine gateway.

## Session lifecycle

Order: launch, breakpoint, continue, await stop, inspect, stop. Every await carries a timeout; the caller budget caps the backend budget. Each wait consumes only events newer than its watermark.

Every target operation runs inside one daemon session; start it once (`dap daemon start`) and share it. There is no per-command ephemeral session: a bare `dap debug` exits after reporting the session, so later commands cannot see it. Breakpoint plus continue plus await must share that one daemon session. The daemon process owns the session, not the calling process.

## Verb selection

- Prefer read-only verbs for state and snapshots: version, threads, context (threads + stack + locals), variables, perf sampling.
- Stateful work converges on a few verbs: breakpoint, continue, step, pause, await stop, stop session.
- Expression evaluation may execute target code; treat it as a write, never use it on read-only paths.

## Failure classification

- Unavailable: no response, timeout, nonzero backend exit, failed probe. Wait and back off; no tight retry loops. Fail fast while the breaker is open.
- Rejected: bad parameters, unknown session, unknown breakpoint, unsupported operation. Fix the request; do not retry it unchanged.
- Protocol: undecodable output, version mismatch, missing envelope fields. Stop and reconcile both ends; do not retry.
- Credential: refused authentication, out-of-scope project. Check credentials and scope; retrying is pointless.

## Boundaries

- Environment, daemon lifecycle and configuration resolution live in `dap-setup`.
- Command flag details live in `dap-cli`.
- Programmatic integration lives in `cli-debugger-sdk`.

## Scripts

- `scripts/dap-call.mjs`: version-locked thin caller. Resolves the executable, forwards stable subcommands, passes the envelope through untouched.
- `scripts/check-env.mjs`: minimal liveness probe (Node >= 22 and a working `dap version --json`). Reports availability with a fix direction on failure.

## References

- `references/protocol-selection.md`: target type to protocol and launch mapping.
- `references/error-mapping.md`: debugger errors to the four classes.
- `examples/debugging-session.md`: one complete breakpoint session.