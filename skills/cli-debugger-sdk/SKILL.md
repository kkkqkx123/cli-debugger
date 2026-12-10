---
name: cli-debugger-sdk
description: Integrate debugging programmatically with the cli-debugger SDK: Debugger lifecycle and connection modes, breakpoints, inspection, events, multi-target orchestration and the PerfClient facade. Load when writing code against the package instead of shelling out to dap. Trigger words: sdk, programmatic, Debugger, headless, events, PerfClient, ESM.
compatibility: Requires the cli-debugger package and Node.js >= 22 (ESM-only).
---

# cli-debugger SDK Skill

Programmatic integration. Command-line equivalents live in `dap-cli`; environment setup lives in `dap-setup`; live-session methodology lives in `debug-service`.

## When to use

- Drive debugging from code: headless pipelines, agents, CI.
- Subscribe to stop, output and state events instead of polling the CLI.
- Orchestrate several targets or sample performance with typed results.

## Prerequisites

- The package is ESM-only; CommonJS consumers use dynamic `import()`.
- `launch` and `attach` require an explicit target and never read config files implicitly.
- `connect` without arguments resolves files plus environment; explicit arguments are never implicitly merged with them.

## Lifecycle

Pick one entry per scenario: direct connect, daemon-hosted connect, managed launch, attach to a live adapter, or attach to an existing daemon session. Disconnect optionally keeps the daemon session; terminate ends the target and cleans up. Restart reuses the original parameters; sessions and active-session switching manage multiplexing.

## Core loop

Set source context depth once, then converge on: breakpoint, wait for stop with a timeout, inspect, step as needed, drain output, terminate. Chain context setters; register event handlers before waiting.

## Subsidiary modules

Query builds rich inspections, assert serves tests, format renders strings, group orchestrates several targets serially or in parallel, launch normalizes options, logpoints render-then-continue without stopping. Prefer the high-level performance client over the low-level analyzer; the analyzer stays exposed as an escape hatch.

## References

- `references/api-overview.md`: lifecycle modes, configuration semantics, event model, subsidiary modules.

## Examples

- `examples/headless-session.md`: one managed launch from breakpoint to output drain and terminate.