# CLI Debugger - Project Context Documentation

## Language

Always use English in code, comments, logging, error info or other string literal. Use Chinese in docs (except code block)
**Never use any Chinese in any code files.**

## Project Overview

`cli-debugger` is a **multi-language debugging CLI and programmable SDK** built with TypeScript. The core objective is a lightweight, scriptable debugging tool that supports multiple protocols (JDWP, DLV, LLDB, DAP-based debuggers, CDP) and exposes both a command-line interface and a programmatic API.

### Key Features

- **Programmable API**: The `Debugger` SDK is the chainable, event-driven replacement for the former DSL layer
- **Multi-Protocol Support**: Unified `DebugProtocol` interface with protocol-specific implementations
- **Persistent Sessions**: Optional daemon that owns sessions, buffers events and supports `await` semantics across CLI processes
- **Performance Domain**: `dap perf` and `cli-debugger/perf` provide cross-language CPU/memory/GC/trace analysis
- **Flexible Output Formats**: Text, JSON and table output for the CLI; string renderers for the SDK
- **Configuration Management**: TOML files, environment variables and CLI flags merged through Zod-validated configuration
- **Cross-Platform Compatibility**: Windows, macOS and Linux (Node.js 22.13+)

---

## Technology Stack

### Programming Language

**TypeScript 6.x** (ESM)

### Core Dependencies

- **zod v4.3.6**: Runtime validation for configuration and inputs
- **commander v14.x**: CLI framework for building the command structure
- **chalk v5.6.x**: Colored terminal output
- **ws v8.20.x**: WebSocket support for CDP and streaming

### Dev Dependencies

- **typescript v6.0.x**: TypeScript compiler
- **vitest v4.1.x**: Unit testing framework
- **@vitest/coverage-v8 v4.0.x**: Code coverage
- **eslint v10.x**: Code linting
- **prettier v3.8.x**: Code formatting
- **rimraf v6.1.x**: Directory cleanup

### Project Architecture

- Single package structure with explicit subpath exports
- Layered design: `types/` → `protocol/` + `cdp/` → `session/` → `daemon/` + `sdk/` → `cli/`
- `perf/` is an independent domain that may depend on `types/` and `cdp/`, never on `cli/` or `daemon/`
- ESM module system with NodeNext resolution

## Project Structure

```
cli-debugger/
├── src/
│   ├── index.ts                   # Library entry: types + session + SDK (+ protocol registration)
│   ├── types/                     # Cross-layer data contracts (including PerfTargetHint)
│   ├── protocol/                  # DebugProtocol interface, registry and implementations
│   │   ├── jdwp/ dlv/ lldb/ dap/ py-debug/ js-debug/
│   │   └── base.ts client.ts errors.ts extended.ts
│   ├── cdp/                       # Shared Chrome DevTools Protocol transport
│   ├── session/                   # In-process session state (SessionManager)
│   ├── daemon/                    # Persistent session service (IPC server/client, target launch)
│   ├── ipc/                       # Length-prefixed JSON transport and socket paths
│   ├── sdk/                       # Public programmatic API (Debugger/query/assert/format/config/perf)
│   ├── perf/                      # Performance domain
│   │   ├── analysis/              # Generic analyzers and native symbolization
│   │   ├── profilers/             # Language-specific profilers
│   │   ├── parsers/ tools/ runners/ compose/ diagnostics/
│   │   └── types/ catalog/ gate/ target/ output/ jmx/ runtime/
│   ├── cli/
│   │   ├── index.ts               # Program assembly and daemon preAction
│   │   ├── context.ts             # CliContext (shared state + session helpers)
│   │   └── commands/              # Command groups (session, execution, breakpoints, inspection, daemon, perf)
│   └── platform/                  # Process discovery used by perf target resolution
├── docs/                          # Guides, protocol notes, perf design, plans (active/backlog/archive), archive
├── skills/                        # Deployment-facing agent skills (debug-service, dap-setup, dap-cli, cli-debugger-sdk)
├── tests/                         # e2e and daemon-e2e suites
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## Core Architecture

### 1. Protocol System (`src/protocol/`)

The **`DebugProtocol` interface** is the core interface that all protocol implementations must follow, defining complete debugging operations:

| Category              | Methods                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| Lifecycle             | `connect()`, `close()`, `isConnected()`                                        |
| Metadata              | `version()`, `capabilities()`, `protocolName()`, `supportedLanguages()`        |
| Thread Management     | `threads()`, `stack()`, `threadState()`                                        |
| Execution Control     | `suspend()`, `resume()`, `stepInto()`, `stepOver()`, `stepOut()`               |
| Breakpoint Management | `setBreakpoint()`, `removeBreakpoint()`, `clearBreakpoints()`, `breakpoints()` |
| Variable Inspection   | `locals()`, `fields()`                                                         |
| Event Handling        | `waitForEvent()`                                                               |

**Protocol Registration and Creation Flow**:

```typescript
// Register protocol (typically in module initialization)
registerProtocol("jdwp", (config) => new JDWPClient(config));

// Create client
const client = await createClient({
  protocol: "jdwp",
  host: "127.0.0.1",
  port: 5005,
});
```

**Configuration Validation**: Uses Zod schema for runtime validation with automatic type inference.

### 2. Session and Daemon (`src/session/`, `src/daemon/`)

`SessionManager` owns in-process protocol clients and the active thread/frame state. The daemon wraps the same manager for persistent sessions: `DaemonServer` owns sessions, buffers events per session and serves length-prefixed JSON over IPC; `DaemonClient` and `DaemonProtocolClient` expose that state to the CLI and SDK. `daemon/launch.ts` builds and manages target processes.

### 3. SDK (`src/sdk/`)

The SDK is the public programmatic surface: `Debugger` (chainable and event-driven), `query`, `assert`, `format`, `config` and the `sdk/perf` facade. The former `DebugDSL` module no longer exists; use `Debugger` instead.

The `dap` CLI does NOT wrap the `Debugger` SDK class: CLI commands operate on `SessionManager` protocol clients directly (or issue `DaemonClient` IPC requests), sharing only `query.readSourceContext` and `config.detectProtocol` with the SDK. Both surfaces inject the same `remoteClientFactory` in daemon mode.

### 4. Performance Domain (`src/perf/`)

`perf` is a self-contained domain organized by responsibility: language profilers (`profilers/`), generic analyzers (`analysis/`), tool runners (`tools/`, `runners/`), artifact parsers (`parsers/`), composition workflows (`compose/`), diagnostics, reporting and the capability catalog. Protocol clients expose `PerfTargetHint` from `types/`; the perf domain must not be imported by `protocol/`.

### 5. Configuration System (`src/sdk/config/`)

Configuration is loaded from TOML files and environment variables, then validated with Zod and merged in this priority order:

1. Default values (defined in Zod schema)
2. Global config (`~/.config/debugger/config.toml`)
3. Project config (`.debugger.toml`)
4. Environment variables (`DEBUGGER_*`)
5. Command-line flags

Use `ConfigBuilder`/`Presets` for programmatic configuration and `ConfigLoader` for file/environment loading.

**Scope note**: `Debugger.connect()` and `Debugger.connectViaDaemon()` fall back to `resolveDebugConfig()` (defaults → global config.toml → project .debugger.toml → `DEBUGGER_*` env) when called without arguments. Passing an explicit config keeps the previous behavior — no implicit partial merge with files/env. `Debugger.launch()`/`attach()` require an explicit `program` and never read configs automatically. The automatic consumer of the raw config chain is the `dap perf` CLI command group. Use `resolveDebugConfig(overrides)` for mixed semantics.

**API reference**: JSDoc in `src/` is the single source of truth for API docs; regenerate the typedoc HTML reference with `npm run docs:api` (output `docs/api/` is gitignored, never commit it). User-facing error handling is documented in `docs/guides/errors.md` — keep its tables in sync with `ErrorCodes` / `PerfErrorCode` / daemon error codes when adding new ones.

### 6. Output and Formatting

- CLI output goes through `src/cli/formatter.ts` (`writeResult`, `writeTable`, `writeError`, context rendering).
- SDK string formatting lives in `src/sdk/format/`.
- `src/perf/output/` renders perf reports (Markdown, HTML, bundles).

There is no separate `src/output/` or `src/monitor/` module.

## Key Commands and Usage

### check

```powershell
npm run typecheck
```

### Lint & Test

```powershell
npm run lint
npm test
npm test -- <path>
```

### Basic Usage

```powershell
# CLI usage (after build)
dap --help
dap --host 192.168.1.100 --port 5005 threads
dap --json stack --thread-id 1
dap --daemon debug jdwp --program Main

# Programmatic API usage
import { createClient, Debugger, Presets } from 'cli-debugger';

// Direct protocol client
const client = await createClient({ protocol: 'jdwp', port: 5005 });
const threads = await client.threads();
await client.suspend(threads[0].id);

// SDK
const dbg = await Debugger.connect(Presets.jdwp(5005));
await dbg.breakpoint('com.example.App:42');
await dbg.continue();
```

---

## Development Conventions

### Configuration Standards

- All configuration schemas must be defined with Zod for runtime validation
- Environment variables must use the `DEBUGGER_` prefix uniformly
- Configuration validation errors should throw `APIError` with `InputError` type

### Error Handling Standards

- Use the structured error factories from `src/protocol/errors.ts` (`inputError`, `connectionError`, `protocolError`, `commandError`, `internalError`) instead of bare `throw new Error(...)` in protocol, session, SDK and CLI layers. Bare `Error` is acceptable only for programmer mistakes (assertions, unreachable states).
- Error classification: invalid user input → `InputError`; connection/transport failures → `ConnectionError`; protocol decoding/encoding → `ProtocolError`; resource-not-found and unsupported operations → `CommandError`; unexpected internal failures → `InternalError`.
- Never let an `APIError` lose its `type`/`code`/`context` when crossing the daemon IPC boundary: the server serializes it with `serializeAPIError` and the client rebuilds it with `deserializeAPIError` (see `src/daemon/server.ts` / `src/daemon/client.ts`). Do not flatten it to a string message.
- The perf domain keeps its own `PerfError` with `perf.*` string codes and `suggestions`; do not convert perf failures into `APIError`.
- CLI error output goes through `writeError`/`writeCliError` in `src/cli/formatter.ts`. Errors are written to **stderr** (stdout is reserved for result data and piping). `writeCliError` maps `ErrorType` to exit codes: input=1, connection=2, protocol=3, command=4, internal=5. `perf watch --fail-on-alert` uses 6 (alert), `perf gate` uses 7 (regression), and `dap await` uses 124 (timeout). Use `writeCliError(err, mode, prefix)` for caught unknown errors instead of hand-rolling `err instanceof Error ? err.message : String(err)`.
- Deliberately swallowed errors must have a comment explaining why (best-effort cleanup, optional feature probing, etc.).

### Type Safety

- Use strict TypeScript compiler options
- Avoid `any` type; use `unknown` when type is truly dynamic
- Export cross-layer interfaces and data contracts from `src/types/`
- Export protocol-specific contracts from their protocol module
- Use Zod schema inference for configuration types (`z.infer<typeof Schema>`)

### Testing

- Unit tests live in `__tests__` next to the module under test.
- E2E suites live in `tests/e2e/`; daemon end-to-end tests live in `tests/daemon-e2e/`.
- `npm test` runs deterministic unit tests only. Use `npm run test:e2e` or `npm run test:daemon-e2e` for toolchain-dependent suites.
- Use Vitest's `describe`, `it`, `expect` pattern.
