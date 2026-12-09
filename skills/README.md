# cli-debugger Skills

Two groups of agent guides live here. Do not mix them.

- `debug-service/`: user-facing skill (session orchestration, protocol selection, error classification, thin caller scripts). Load it for external integration and live debugging.
- Remaining files in this directory: developer guides for the cli-debugger project itself (architecture, protocol internals, testing). Load them only when changing this project's code.

## Quick reference

| File | Content | When to use |
|------|---------|-------------|
| architecture.md | Project layout, module dependencies, core `DebugProtocol` interface | Understanding the architecture, adding a protocol |
| dlv-protocol.md | Delve RPC API, JSON-RPC transport, goroutine/stacktrace/breakpoint | Go debugging work |
| jdwp-protocol.md | JDWP packet format, events, breakpoint types | Java debugging work |
| lldb-protocol.md | LLDB Python bridge, eval parameter shapes | C/C++/Rust debugging work |
| cli-commands.md | Commander definitions, auto-context mode | Changing or adding CLI commands |
| testing-guide.md | Vitest setup, mock patterns, RPC test pitfalls | Writing or fixing tests |
| common-patterns.md | Common patterns and pitfalls | Debugging tricky issues |

## Project status

- `DebugProtocol` core interface: stable
- DLV protocol: complete
- JDWP protocol: complete
- LLDB protocol: complete
- DebugPy protocol (DAP): complete (attach plus daemon-hosted launch, full e2e coverage; requires `pip install debugpy` first)
- js-debug protocol (CDP): complete (direct Node.js inspector CDP endpoint, no external adapter; launch via `node --inspect`)

## Quick commands

```bash
npm install          # Install dependencies
npm run build        # Build
npm test             # Run all tests
npm run test:unit    # Unit tests only
npm run typecheck    # Type check
```
