# SDK Design Analysis and Refactoring Plan

Date: 2026-11-28

## 1. How the SDK Is Provided

The SDK lives in `src/sdk/` and is exposed through two export surfaces:

| Import path | Contents |
|---|---|
| `cli-debugger` (root, `src/index.ts`) | types + protocol + SessionManager + CLI + SDK + daemon |
| `cli-debugger/sdk` (`src/sdk/index.ts`) | SDK facade only: `Debugger`, events, config, query, assert, format |
| `cli-debugger/sdk/{config,query,assert,format}` | per-module subpath exports |

`package.json` declares 7 subpath `exports` entries; `files` ships only `dist`.

### Core pieces

- **`Debugger` class (`src/sdk/debugger.ts`, ~900 lines)** — multiple construction
  paths (`connect`, `from`, `preset`, `connectViaDaemon`), Zod-validated config,
  high-level control API returning `AutoContext`, lazy `query`/`assert`/`format`
  submodules, polling-based watch, optional daemon routing.
- **Event system (`src/sdk/events.ts`)** — wraps pull-based `waitForEvent(timeout)`
  into a Node.js `EventEmitter` push model via a 200 ms poll loop; typed
  `on/off/once` overloads plus a `"*"` wildcard event.
- **Layering** — `DebugProtocol` interface → 5 protocol implementations →
  `SessionManager` → SDK facade → CLI. The SDK depends only on the interface.

## 2. Assessment Summary

Sound: single-direction layering, controlled export paths, single-point config
validation (Zod), ergonomic `AutoContext` / implicit thread context, Playwright-style
assert module.

Issues identified (ordered by priority):

1. **Root entry over-exports** — `export * from "./protocol/index.js"` (and daemon)
   makes protocol internals part of the public API, harming encapsulation and
   future semver flexibility.
2. **`Debugger` class too large** — watch polling logic is duplicated between
   `watchVariable` and `watchExpression`.
3. **`pollLoop` swallows all errors** — the `catch` block silently ignores every
   exception, not just timeouts; protocol errors are lost.
4. **Package name mismatch in doc comments** — examples say `@cli-debugger/sdk`
   but the package is `cli-debugger`; copied examples would fail to import.
5. **`readSourceContext` uses `readFileSync`** — sync disk IO on the async SDK
   path can block the event loop (e.g. inside watch loops).
6. **`Debugger.preset()` is redundant** — pure alias of `connect`; removed in a
   follow-up cleanup, with usages migrated to `connect(Presets.*(...)`.

## 3. Modification Plan

| # | Change | Files | Risk |
|---|---|---|---|
| A | Distinguish timeout vs protocol error in `pollLoop`; surface protocol errors as `error` events | `src/sdk/events.ts` | low |
| B | Fix doc-comment package names | `src/sdk/index.ts`, `src/sdk/assert/index.ts` (grep-driven) | none |
| C | Convert `readSourceContext` to async (`fs.promises.readFile`) and await it at call sites | `src/sdk/query/index.ts`, callers | low |
| D | Extract shared watch polling into a private helper inside `Debugger` | `src/sdk/debugger.ts` | low |
| E | Remove `export *` of protocol/daemon from the root entry; export an explicit, minimal list | `src/index.ts` | medium — checked against internal imports first |

`Debugger.preset()` was later removed; use `Debugger.connect(Presets.jdwp(5005))` instead.

## 4. Verification

- `npm run typecheck`
- `npm test`
