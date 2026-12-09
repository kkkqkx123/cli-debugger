# SDK 性能（perf）集成整改任务清单与方案

日期：2026-12-09
范围：`src/perf`（性能域）、`src/sdk/perf`（SDK 门面）、`src/sdk/debugger.ts`、`src/types/perf.ts`、README
前置分析：见本文件「附录 A：现状与问题」。结论：分层与复用合理，但存在两个实质缺口——**执行器远程化覆盖不全（多数采样器硬编码本地执行，SSH/daemon 会静默本地执行）**与**门面能力不及 CLI（缺能力级入口）**；另有事件模型、懒加载、目标输入健壮性、文档与测试等次级问题。

本方案遵循：不改动既有采样语义；不重命名/删除已冻结能力名；新增能力只做增量；代码文件内一律英文，文档用中文。

---

## 1. 任务总览（按优先级）

| 编号 | 任务 | 优先级 | 状态 | 关键文件 |
| ---- | ---- | ------ | ---- | -------- |
| T1 | 事件模型补全：`error` 桥接 + `profile` 事件携带 `result`/`durationMs` | P0 | 本次完成 | `src/sdk/perf/events.ts`、`client.ts` |
| T2 | 新增能力级分发器 `dispatchPerfCapability`（SDK 复用，消除门面与 CLI 能力落差） | P0 | 本次完成 | `src/perf/dispatch.ts`（新增） |
| T3 | `PerfClient.run(capability, target, options)` 能力级入口并对外导出 | P0 | 本次完成 | `src/sdk/perf/client.ts`、`index.ts`、`src/sdk/index.ts` |
| T4 | 远程执行诚实化守卫：非本地 runner 且能力不支持远程时显式报错 | P0 | 本次完成 | `src/perf/dispatch.ts`、`runner.ts` 旁路元数据 |
| T5 | README 补充 `PerfClient`/`dbg.perf`/`run` 使用示例 | P1 | 本次完成 | `README.md` |
| T6 | 单测：dispatch / events / run；跑 typecheck 与全量单测 | P0 | 本次完成 | `src/perf/__tests__/`、`src/sdk/perf/__tests__/` |
| T7 | 统一 runner 全量透传（所有 profiler/tool/compose 接受并透传 runner） | P1 | 部分完成（tools/analysis/jvm/python/go/analyzer/cpu.profile 已接入；远端文件读取与 provider/compose 其余路径待补，见测试说明文档） | 40+ 处 `LocalCommandRunner` 硬编码点 |
| T8 | CLI `run.ts` 与 SDK 共享 `dispatch.ts`，删除重复切换逻辑 | P1 | 本次完成 | `src/cli/commands/perf/run.ts` |
| T9 | SDK 对 perf 域改为动态加载，修正导入即加载 analyzer 栈 | P2 | 暂缓（受同步 `Debugger.perf` API 约束，需异步入口，见测试说明第 4 节） | `src/sdk/debugger.ts`、`src/sdk/index.ts` |
| T10 | 目标输入改为 Zod 判别联合，替换鸭子类型探测 | P2 | 暂缓（行为敏感，见测试说明第 4 节） | `src/sdk/perf/target.ts` |
| T11 | `watch` 支持 SSH（`SshCommandRunner` 实现 `PerfWatchExecutor`） | P2 | 本次完成（诚实化：SSH 下显式报不支持，不静默本地） | `src/sdk/perf/client.ts` |

> 本次落地 T1–T6；T7–T11 已在第 5 节给出方案与影响面，作为后续阶段执行，避免在无法跑通真实工具链/远端环境的会话中一次性改动 40+ 采样路径带来回归风险。

---

## 2. 本次实施任务（T1–T6）详细方案

### T1 事件模型补全

现状问题：
- `PerfEventEmitter.emitError` 仅在存在监听器时 emit（`events.ts`），异常路径从不主动桥接，订阅者拿不到失败信号。
- `PerfProfileEvent` 仅携带 `capability`/`target`，不含结果与耗时，订阅者无法消费分析产物。

方案：
- `PerfProfileEvent` 增加可选 `result?: unknown`、`durationMs?: number`。
- `emitProfile(capability, target, extra?)` 支持传入 `result`/`durationMs`。
- `client.ts` 各组合方法统一经由私有 `runProfile(capability, target, fn)` 包装：记录耗时、成功时 emit `profile`（含结果与耗时）、失败时 `emitError` 后原样抛出。保留 `emitError`「无监听者则静默」的现有语义（避免 Node `error` 事件无监听者抛错）。

影响面：`events.ts`、`client.ts`；无行为破坏（字段为可选增量）。

### T2 能力级分发器 `src/perf/dispatch.ts`

目标：为 SDK 提供与 CLI `run` 对等的能力执行入口，消除「门面只能跑 12 个组合，其余要下沉到 analyzer」的落差。

设计：
- 新增纯函数 `dispatchPerfCapability(analyzer, capabilityName, target, options)`，签名与 CLI `run.ts` 的 `runCapability` 对齐，但 options 使用干净的类型化字段（数值型），与 CLI 的字符串选项解耦。
- 从 CLI `run.ts` 迁移 switch 全部 case；每个能力的默认时长/间隔/条数等保持与 CLI 完全一致（如 `cpu.profile` 默认 8000ms、`gc.jfr` 默认 15000ms 等），默认值在本模块内定义。
- 提供 `capabilityNeedsTarget(name)`（迁移 CLI 的 `needsTarget` 白名单）与 `capabilitySupportsRemoteRunner(name)`（哪些能力真正把命令交给注入的 runner 执行）。
- 未知能力 → `PerfError(NotImplemented)`；缺少必需输入（如 `flame.render` 缺 `folded`）→ `PerfError(InvalidInput)` 并给出 suggestions，与 CLI 一致。
- 模块只依赖 `src/perf/*` 与其类型，不依赖 `src/cli/*`。

`DispatchOptions` 字段（全部可选）：`durationMs, intervalMs, top, live, event, tool, mode, cmd, onlyDeadlocks, samples, log, settings, jmxUser, jmxPassword, capture, file, baselineFile, outputFile, out, dir, benchTime, profiles, folded, pprof, url, server, app, command, symbolize, binary, debuginfodUrl, checkupFormat`。

### T3 `PerfClient.run` 能力级入口

- `PerfClient.run(capability, target?, options?)`：
  1. `getPerfCapability` 校验，未知则报错并附带 `suggest`。
  2. `capabilityNeedsTarget` 为真则 `resolve` 目标，否则允许不传。
  3. 若配置了非本地 runner（SSH/daemon）但该能力不支持远程（T4 判定），抛显式 `PerfError`（见 T4）。
  4. 调用 `dispatchPerfCapability`，经 `runProfile` 包装（T1）以便事件与计时。
- 在 `src/sdk/perf/index.ts` 与 `src/sdk/index.ts` 导出 `PerfRunOptions` 类型（若需要）。

### T4 远程执行诚实化守卫

问题：`PerfAnalyzer` 只把 runner 注入给 rust/dotnet/ruby/php/native 与 cpuProfile 符号化；JVM/Python/Go/Node 采样器构造不接受 runner、内部硬编码 `LocalCommandRunner`。用户设了 SSH/daemon runner 后，这些能力会静默在本机执行（对远端 pid 必然失败或结果错误），且无任何提示。

方案（低成本、诚实化）：
- 在 `dispatch.ts` 维护 `capabilitySupportsRemoteRunner(name): boolean`，标注哪些能力确实使用注入 runner（依据现有注入点：rust/dotnet/ruby/php/native 相关能力 + 符号化）。
- `PerfClient.run` 在调用前判定：若当前 runner 非 `LocalCommandRunner`（即 SSH/Daemon）且 `!capabilitySupportsRemoteRunner(name)`，抛 `PerfError(UnsupportedPlatform)`（或专用码），suggestions 提示：改用端点式目标（pprof/CDP/JMX）或移除远程 runner 在本机执行。
- 不做静默回退。这样把「假象的远程能力」变成显式错误，符合分析结论「显式报错而非静默本地」。

> 说明：真正的全量远程化是 T7，本任务只做「诚实化」，不改变任何采样路径。默认未设置远程 runner 时（本地场景）完全不受影响。

### T5 README

在性能章节补充：`import { createPerfClient } from "cli-debugger/sdk/perf"` 与 `dbg.perf` 用法示例，明确 `sdk/perf`（`PerfClient`）为推荐入口、`analyzer` 为逃生舱、`run` 为能力级入口。

### T6 测试

- `src/perf/__tests__/dispatch.test.ts`：用假 analyzer（stub 各原子与 compose）覆盖若干能力的分发与默认值、未知能力报错、缺参报错、`capabilityNeedsTarget`/`capabilitySupportsRemoteRunner` 判定。
- `src/sdk/perf/__tests__/perf-sdk.test.ts` 扩展：`events` 携带 result/durationMs；`run` 走 dispatch；远程守卫报错。
- 验证命令：`npm run typecheck`、`npx vitest run src/sdk/perf src/perf/__tests__/dispatch.test.ts`、`npm test`。

---

## 3. 验收标准（本次）

- `npm run typecheck` 通过。
- 新增/相关单测通过；`npm test` 全量单测通过。
- `PerfClient.run` 能分发本次覆盖的能力并与 CLI 默认值一致（由单测锁定）。
- 事件订阅可拿到 `result`/`durationMs`，失败会触发 `error` 事件。
- 非本地 runner + 不支持远程的能力 → 显式 `PerfError`，不静默本地执行。
- README 出现 `createPerfClient`/`dbg.perf`/`run` 示例。

---

## 4. 风险与取舍

- T2 与 CLI `run.ts` 短期存在切换逻辑重复；本次不重构 CLI（避免无法跑真实工具链时改坏 CLI 分发），在 T8 统一，重复仅限新增模块。
- T4 的能力支持表需人工维护，可能与 T7 进展不一致；已在注释标注来源，T7 完成后应重新校准。
- 事件 `result` 为大对象，订阅者需自行决定是否序列化；不改变既有事件形状（新增可选字段）。

---

## 5. 后续阶段方案（T7–T11，概要）

- **T7 统一 runner 透传**：为 `ExternalCommandRunner` 在 `JvmProfiler/PythonProfiler/GoProfiler/NodeProfiler/CpuProfiler/MemoryAnalyzer` 等增加可选 `runner`，并将 `tools/*` 中硬编码 `new LocalCommandRunner()` 改为 `options.runner ?? new LocalCommandRunner()`；`compose/*` 增加 `Deps.runner` 并透传；`runtime/provider.ts` 的 `RuntimeProviderContext` 增加 `runner`。影响面 40+ 处，需按语言分批并逐语言回归。
- **T8 CLI 复用 dispatch**：`run.ts` 改为「解析选项 → 调 `dispatchPerfCapability`」，删除 switch，彻底消除重复。
- **T9 懒加载**：`debugger.ts` 的 `get perf()` 保持同步 API 的前提下，将 `supportsPerf`/`createPerfClient` 及其重型依赖改为惰性引用（或提供异步 `perfAsync()` 过渡），避免导入 SDK 即加载 analyzer 栈。
- **T10 目标输入 Zod 化**：以 discriminated union 替换 `target.ts` 的鸭子类型探测，保留现有外部行为。
- **T11 watch SSH**：为 `SshCommandRunner` 实现 `PerfWatchExecutor.watch`（远端启动 + 轮询），或在纯 SSH 场景显式返回不支持。

---

## 附录 A：现状与问题（分析摘要）

1. 集成路径：`protocol` 通过 `types/perf.ts` 的 `PerfTargetHint` 暴露目标提示（解耦）→ `src/perf` 独立域聚合 `PerfAnalyzer` → `src/sdk/perf` 的 `PerfClient` 薄门面 → `Debugger.perf` getter 注入 session/daemon/hint；包导出 `./sdk/perf`、`./perf`。
2. 已实现能力：目标解析、配置构造、12 个组合工作流、原子逃生舱、运行存档、门禁/趋势、doctor/diagnose、watch、推送、Markdown/HTML/bundle 交付、query/format/events/assert、能力目录、跨 9 种语言采样。
3. 问题：
   - 远程执行覆盖不全（`analyzer.ts` 仅 5 个 profiler + 符号化接收 runner；`python.ts:112`、`jvm.ts:515` 硬编码 `LocalCommandRunner`；`memoryProfile` 无 runner 参数）。
   - 门面能力不及 CLI（CLI ~67–72 能力 vs 门面 12 组合 + 原子）。
   - 文档未展示 `PerfClient`；懒加载被 `debugger.ts:49-50` 顶层 import 破坏；目标输入鸭子类型；事件缺错误桥接与结果载荷；watch 无 SSH；`sdk/perf` 单测偏薄。
