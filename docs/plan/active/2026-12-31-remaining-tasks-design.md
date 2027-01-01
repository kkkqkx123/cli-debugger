# 剩余任务整体设计方案（2026-12-31）

状态：**待实施（本阶段全部完成）**
基线：`main@b841cca update ftrace integration`
范围：覆盖 `docs/plan/active/` 与 `docs/plan/` 中仍标注为「后续 / 不在本轮 / 待实施 / P1b / P2」的**全部剩余任务**。
按本次明确要求：**此前所有「后续 / 不在本轮」的说明一律作废，下列剩余任务全部纳入本阶段并一次性完成，不再延期。**

---

## 1. 界定与依据

本方案承接 `b841cca`（ftrace 集成 P0 收尾）。为确定「剩余任务」清单，逐个复核了以下计划文档与对应代码现状：

- `docs/plan/active/2026-12-21-output-formatting-p1-design.md` §3.5（P1b：扩展类型化 registry）
- `docs/plan/active/2026-12-31-native-ftrace-integration-design.md`（D3 多后端 registry、§五 非目标：bpftrace 双实现收口）
- `docs/plan/active/2026-12-15-native-debugging-perf-completion-plan.md`（Phase 5 native 语义补全、Phase 6 进阶/外部工具）
- `docs/plan/active/2026-12-14-directory-structure-refactor.md` / `2026-12-14-p1-module-splits-design.md`（P2 大文件深拆、协议命名收敛）
- `docs/plan/existing-language-tool-coverage-design.md`（阶段 P2 平台与外部工具）
- `docs/plan/cli-command-parameter-refinement.md`（阶段二、三）
- `docs/plan/phase2-api-convergence-design.md` / `sdk-api-style-refinement.md`（Batch 3 / Phase 2 破坏性项）

代码现状证据（实测）：

| 事实 | 证据 |
| --- | --- |
| `outputKind` 仍是自由字符串 | `src/perf/catalog/definition.ts:153` |
| 类型化 registry 仅覆盖 3 种 kind | `src/perf/output/markdown/registry.ts`（`cpu.profile`/`mem.diff`/`cpu.diff`） |
| 字段名仍靠候选列表猜测 | `src/perf/output/markdown/sections.ts`（`NAMED_ARRAYS` 7 条 `nameFields/valueFields`） |
| `bpftrace`/`bcc` 双实现 | `src/perf/analysis/native/tool-ops.ts`（`bpftrace`/`bccTool`）与 `src/perf/analysis/syscall.ts`（`trace`/`bcc`）→ `src/perf/tools/syscall.ts`（`runBpftrace`/`runBcc`）；后者未被 dispatch 引用 |
| ftrace 仅有 trace-cmd 单后端 | `src/perf/analysis/native/ftrace-ops.ts`、`src/perf/tools/trace.ts` |
| native 语义未补 | `src/perf/catalog/capabilities/core.ts`：`thread.dump`(jvm)、`thread.hang`(jvm/go/python)、`mem.diff`(jvm/go/js/python)、`trace.run`(go) |
| Phase 6 / P2 外部能力缺失 | 全仓无 `native.sample/atos/instruments/dtrace/vtune`、`dotnet.etw`、`jvm.jol/jhsdb/jmc`、`node.clinic/0x`、`php.blackfire/fpm`、`native.sanitizers` 等条目 |
| 巨型文件仍在 | `sdk/debugger.ts 2207`、`protocol/jdwp/client.ts 2148`、`protocol/dlv/client.ts 1330`、`daemon/server.ts 1048` |
| 协议双别名并存 | `src/protocol/index.ts:92-93` 同时注册 `debugpy` 与 `py-debug` |

---

## 2. 剩余任务台账

| 编号 | 工作流 | 任务 | 来源 | 优先级 |
| --- | --- | --- | --- | --- |
| RW-1 | WS1 输出渲染 | perf 结果全量类型化：`outputKind` 强类型化 + 渲染 registry 覆盖全部 kind、删除字段名猜测 | output-formatting-p1 §3.5 | P0 |
| RW-2 | WS2 原生追踪 | `bpftrace` 双实现收口为单一实现 | ftrace §五 | P0 |
| RW-3 | WS2 原生追踪 | `bcc` 双实现收口为单一实现 | ftrace §五 | P0 |
| RW-4 | WS2 原生追踪 | `native.ftrace` 多后端 registry（trace-cmd → perf 降级链） | ftrace D3 | P1 |
| RW-5 | WS3 原生补全 | Phase 5：`thread.dump/thread.hang/mem.diff/trace.run` 的 native 语义实现并放开 runtimes | completion Plan §八 | P1 |
| RW-6 | WS3 原生补全 | Phase 6：rr / 跨平台采样 / jemalloc / VTune·μProf / pahole·NUMA / core 闭环（P-07~P-12） | completion Plan §九 | P1 |
| RW-7 | WS4 结构治理 | `debugger.ts`、`jdwp/client.ts`、`dlv/client.ts`、`daemon/server.ts` 深拆 | structure-refactor P2 | P2 |
| RW-8 | WS4 结构治理 | 协议命名收敛 `debugpy`/`py-debug` | structure-refactor P2 | P2 |
| RW-9 | WS5 覆盖补齐 | 语言/平台 perf 覆盖 P2（macOS/Windows/商业 external + 高级工具） | existing-language §六·P2 | P2 |
| RW-10 | WS6 契约收敛 | CLI 参数收敛阶段二/三 | cli-command-parameter-refinement | P2 |
| RW-11 | WS6 契约收敛 | SDK API 收敛 Batch 3 / Phase 2（破坏性，major） | phase2-api-convergence / sdk-api-style | P2 |
| RW-12 | WS6 契约收敛 | 覆盖率门禁提升 + `perf` workspace / `clients/python` monorepo 评估 | structure-refactor P2 | P2 |

执行原则（全流程强制）：

1. **行为保持优先**：RW-1~RW-8 均为行为保持类改动（除显式声明的破坏性项 RW-11），相同输入输出逐字节一致。
2. **四方一致性**：新增/调整任何 perf 能力必须同时更新 catalog、recipes、dispatch、`REMOTE_SUPPORT`，由一致性单测守护。
3. **五件套**：每个新能力 = catalog 条目 + recipe/dispatch + parser + 单测 + e2e（缺件 skip）。
4. **依赖方向不变**：`perf` 不反向依赖 `cli/daemon`；`format-core` 只依赖 `types`。
5. **文档中文、代码标识符英文**；不新增语言运行时、不新增调试协议族。

---

## 3. WS1 · 输出渲染全量类型化（RW-1）

### 3.1 目标
彻底移除 `NAMED_ARRAYS` 的「字段名候选猜测」，让每种结果 kind 都有显式、编译期可校验的渲染规格；字段改名即编译失败，不再静默退化为 `JSON.stringify(...).slice(0,40)`。

### 3.2 设计

**(a) `outputKind` 强类型化（`src/perf/catalog/definition.ts`）**

```ts
export interface PerfCapability {
  // ...
  outputKind: PerfResultKind;   // was: string
}
```
- 现有全部条目必须落在 `PERF_RESULT_KINDS` 内（`GoProfile[]`、`string[]` 等已在枚举中，无需改动数据）。
- `CapabilityRecipe.output` 已是 `PerfResultKind`，无需改动；新增单测断言 catalog 全部 `outputKind ∈ PERF_RESULT_KINDS`（若尚未存在则补齐）。

**(b) registry 支持多形态 section（`src/perf/output/markdown/registry.ts`）**

```ts
export interface RenderColumn { header: string; }
export interface RenderSection {
  key: string;                                   // 结果数组字段名
  title: string;
  columns: string[];                             // 列头（1~N 列）
  toCells: (row: unknown) => string[];           // 显式字段访问，编译期校验，列数=columns.length
}
export interface ResultRenderSpec { sections: RenderSection[]; }
export const RESULT_RENDER_SPECS: Record<PerfResultKind, ResultRenderSpec | null>;
```
- `renderSection` 泛化为任意列数表格；保留 `… N more (see appendix)` 截断提示行为。
- `RESULT_RENDER_SPECS` 覆盖**全部** `PerfResultKind`：有 top-N 数组的 kind 给出显式 `toCells`（字段访问 cast 到具体结果类型）；无数组的 kind（如 `CommandResult`、`GcAnalysisResult` 标量、`PerfArtifact`）映射为 `null`，走通用 summary/scalar/appendix 渲染。

必须显式覆盖的 kind（含字段来源）：

| kind | 数组字段 | 结果类型 |
| --- | --- | --- |
| `cpu.profile`/`CpuProfileResult` | `hotSpots` | `CpuProfileResult["hotSpots"]` |
| `cpu.diff`/`CpuDiffResult` | `added/removed/changed` | `CpuDiffResult` |
| `mem.diff`/`HeapDiffResult` | `growth` | `HeapDiffResult["growth"]` |
| `mem.histo`/`HistogramResult` | `rows` | `HistogramResult` |
| `mem.profile`/`MemoryProfileResult` | `topAllocs` | `MemoryProfileResult["topAllocs"]` |
| `native.*`/`MemoryProfile` | `topAllocs` | `MemoryProfile["topAllocs"]` |
| `native.callgrind`/`CallProfile` | `functions` | `CallProfile["functions"]` |
| `native.perf.sched`/`SchedulerAnalysis` | `tasks` | `SchedulerAnalysis["tasks"]` |
| `native.ftrace`/`FunctionTrace` | `functions` | `FunctionTrace["functions"]` |
| `native.annotate`/`AnnotateResult` | `hotSpots/sourceSummary` | `AnnotateResult` |
| `native.perf.trace`/`TraceTimeline` | `syscalls` | `TraceTimeline["syscalls"]` |
| `syscall.summary`/`SyscallSummary` | `calls` | `SyscallSummary["calls"]` |
| `cpu.offcpu`/`OffCpuProfile` | `hotSpots` | `OffCpuProfile["hotSpots"]` |
| `thread.lock`/`LockAnalysisResult` | `profile.contentions` | `LockAnalysisResult["profile"]["contentions"]` |
| `benchmark.*`/`BenchmarkResult` | `benchmarks` | `BenchmarkResult["benchmarks"]` |
| `io.profile`/`IoProfileResult` | `profile.topFiles` | `IoProfileResult["profile"]["topFiles"]` |

**(c) 渲染入口（`src/perf/output/markdown/index.ts`）**
- 签名收敛为 `renderResultMarkdown(kind: PerfResultKind, value: unknown, options?)`。
- 删除 `NAMED_ARRAYS` 猜测循环；`spec === null` 时只渲染 target/summary/findings/degradations/scalar/appendix。
- 删除 `sections.ts` 中 `NAMED_ARRAYS`/`renderNamedArray`/`NamedArraySpec`（含 `findString` 兜底猜测），`isEmptyResult` 改为依据 spec section key 判定。

### 3.3 文件
- 改：`src/perf/catalog/definition.ts`、`src/perf/output/markdown/{registry.ts,index.ts,sections.ts}`、`src/perf/output/markdown/table.ts`（如需 `formatPercent` 等辅助）。
- 改测试：`src/perf/output/__tests__/{registry,markdown,table-sections}.test.ts`、`src/perf/catalog/__tests__/*`。

### 3.4 测试与验收
- 新增 `render-coverage.test.ts`：遍历 `PERF_RESULT_KINDS`，断言每种 kind 要么命中 spec、要么为显式 `null`；构造最小样本断言列头与数值格式。
- 既有 `markdown.test.ts`/`table-sections.test.ts` 全绿（渲染一致性护栏，逐字节比对）。
- `npm run typecheck && npm run lint && npm test` 通过。

### 3.5 风险
- `outputKind` 收紧为枚举会暴露历史漂移（如某条目填了枚举外的字符串）。对策：先跑一致性测试列出全部非法值，按 `existing-language` P0 已修正的 `go.bench`/`rust.bench`/`native.gdbstack` 规则订正，再收紧类型。

---

## 4. WS2 · 原生追踪收口（RW-2 / RW-3 / RW-4）

### 4.1 bpftrace / bcc 双实现收口（RW-2、RW-3）

**现状**：`NativeProfiler.bpftrace/bccTool`（`analysis/native/tool-ops.ts`）与 `SyscallProfiler.trace/bcc`（`analysis/syscall.ts`）→ `tools/syscall.ts` 的 `runBpftrace/runBcc` 是两套独立实现；后者当前**未被 dispatch 引用**（`dispatch` 只用到 `syscall.summary`/`syscall.library`），但两套实现存在权限映射、超时、consent、参数拼装的行为漂移风险。

**设计：单一实现源 + 编排委托**

新增 `src/perf/tools/bpftrace.ts`、`src/perf/tools/bcc.ts`（工具层，只做探测/执行/错误映射）：

```ts
// tools/bpftrace.ts
export function resolveBpftraceExecutable(opts): string | undefined;
export async function runBpftraceScript(
  pid: number,
  script: string,
  opts: { timeout?: number; durationMs?: number; toolPaths?; runner? },
): Promise<CommandResult>;   // 统一权限(tracefs/CAP_BPF)与语法错误映射

// tools/bcc.ts
export function resolveBccTool(name: string, opts): Promise<string | undefined>;
export async function runBccTool(
  tool: string, args: string[],
  opts: { timeout?: number; durationMs?: number; toolPaths?; runner? },
): Promise<CommandResult>;
```

- `NativeProfiler.bpftrace/bccTool` 改为：consent 校验 + 委托 `runBpftraceScript`/`runBccTool` + 结果整形（保留 `{script,output}`/`{tool,output}` 契约）。
- 删除 `analysis/syscall.ts` 中 `trace()`/`bcc()` 与 `tools/syscall.ts` 中 `runBpftrace`/`runBcc`（先确认无其它引用；如保留供未来使用，则令其内部转调新工具层，杜绝双实现）。
- `security.ts` 的 `OVERHEAD_LEVELS`、`tools/registration.ts` 保持既有等级。

**测试**：迁移 `tools/__tests__/perf-valgrind-syscall.test.ts` 相关断言到新单测；新增 bpftrace/bcc 的 存在/缺失/权限拒绝/语法错误/超时 五分支。

### 4.2 `native.ftrace` 多后端 registry（RW-4）

**目标**：把 ftrace 后端从硬编码 trace-cmd 抽象为可插拔 registry，实现 `native.ftrace → native.perf.trace` 的能力级与后端级双重降级。

**设计**

新增 `src/perf/analysis/native/ftrace-backends.ts`：

```ts
export interface FtraceBackend {
  readonly name: "trace-cmd" | "perf";
  isAvailable(opts): boolean;
  record(pid: number, opts: { tracer; durationMs; timeout?; outputDir?; toolPaths?; runner? })
    : Promise<{ artifact: string }>;
  report(artifact: string, opts): Promise<FunctionTrace>;
}

export class TraceCmdBackend implements FtraceBackend { /* 复用 tools/trace.ts */ }
export class PerfTraceBackend implements FtraceBackend {
  // 无 function_graph 能力，仅 function 级/局限追踪；report 由 parsers/native/perf-trace.ts 归一为 FunctionTrace
}

export function selectFtraceBackend(opts): FtraceBackend; // 依 availability 排序，trace-cmd 优先
```

- `FtraceOps.ftrace` 改为：`selectFtraceBackend` → `record` → `report` → `removeArtifact`（清理逻辑不变）。
- `parseTraceCmdReport` 保持纯函数；`PerfTraceBackend.report` 复用 `parsers/native/perf-trace.ts` 并映射为 `FunctionTrace`（`tracer` 记 `function`）。
- `doctor.ts`：`tracefs`/`trace-cmd` 预检之上追加「所选后端」状态展示。
- catalog `native.ftrace.requires` 不变（`trace-cmd`+`tracefs`）；`fallback` 已有 `native.perf.trace`。

**测试**：`ftrace-backends` 选择与降级单测（trace-cmd 可用/不可用两路）；fixture 覆盖 `function_graph` 嵌套与 `function` 计次；dispatch 路由单测保持绿。

---

## 5. WS3 · 原生调试与性能补全（RW-5 / RW-6）

### 5.1 Phase 5：native 语义补全（RW-5）

对 Phase 0 收窄的四个通用能力补 native 实现，实现后**放开 catalog `runtimes`**：

| 能力 | native 实现 | 复用 | 结果类型 |
| --- | --- | --- | --- |
| `thread.dump` | `eu-stack`/`pstack` 采样聚合 | `analysis/native/stacks.ts`、`parsers/native/stack-dump.ts` | `ThreadDump` |
| `thread.hang` | 多次 `eu-stack` 采样 + 栈指纹比对判定卡死 | 同上 + `compose/hang-analysis.ts` | `HangAnalysisResult` |
| `mem.diff` | massif/heaptrack 两次快照做增长对比 | `analysis/memory.ts`、`compose/heap-diff.ts` | `HeapDiffResult` |
| `trace.run` | `perf trace` 时间线替代（与 `native.perf.trace` 合并） | `parsers/native/perf-trace.ts` | `TraceAnalysisResult` |

- 改动：`catalog/capabilities/core.ts`（runtimes 增 `native`）、`dispatch/handlers/core.ts`（按 `t.runtime === "native"` 路由到 native 分析器）、`REMOTE_SUPPORT` 同步、`recipes` 增 native 分支。
- 与 Phase 0 收窄不冲突：以最终实现为准更新 catalog。
- 测试：`tests/e2e/scenarios/native/` 组合脚本（探测优先、缺件 skip）；`dispatch`/`catalog` 一致性单测断言 native 目标不再报「runtime 不支持」。

### 5.2 Phase 6：进阶/外部工具（RW-6，P-07~P-12）

全部 `external` 模式（探测/产物导入，不自动安装、不内置采集内核）：

| 编号 | 任务 | 接入方式 | 落点 |
| --- | --- | --- | --- |
| P-07 | `native.rr` | `rr record`/`rr replay` 会话，复用栈解析 | `tools/rr.ts`、`parsers/native/gdb-stack.ts` |
| P-08 | 跨平台采样 | macOS `sample`/`spindown`、Windows WPR/ETW | `tools/macos.ts`、`tools/etw.ts`、`parsers/macos/*` |
| P-09 | `native.jemalloc` | `MALLOC_CONF=prof` + `jeprof` → 复用 pprof 文本解析 | `tools/jemalloc.ts`、复用 `parseHeaptrack` |
| P-10 | `native.vtune.import` / `native.uprof.import` | 导入 CSV/报告（仅解析） | `parsers/external/vtune.ts` |
| P-11 | `native.pahole` / `system.numa` | `pahole` 结构布局、`numastat`/`numactl` 归因 | `tools/pahole.ts`、`tools/numa.ts` |
| P-12 | `native.core` 闭环 | `gcore`/`SaveCore` 保存 + LLDB core 加载离线分析 | 复用 LLDB `saveCore`（Phase 2 已实现）+ core 载入 |

- 每个能力走五件套；`maturity: "external"`，`platforms` 显式标注；缺件 `tool_not_found` + `fallback`。
- 新增结果类型如需（`rr` 复用 `ThreadDump`/`CpuProfile`；`pahole` 新 `StructLayoutResult`）登记 `PERF_RESULT_KINDS`。

**验收**：`dap perf list` 出现全部新增能力；`catalog ↔ recipes ↔ dispatch ↔ REMOTE_SUPPORT` 一致性单测绿；e2e 缺件 skip。

---

## 6. WS4 · 结构与协议治理（RW-7 / RW-8）

### 6.1 大文件深拆（RW-7，纯搬移 + 门面委托，行为保持）

| 目标文件 | 现状 | 拆分方案 |
| --- | --- | --- |
| `sdk/debugger.ts` | 2207 行 | 拆 `debugger/connect.ts`(connect/launch/attach)、`debugger/breakpoints.ts`、`debugger/execution.ts`、`debugger/inspection.ts`、`debugger/events.ts`；`Debugger` 保留为组合门面，public 签名不变 |
| `protocol/jdwp/client.ts` | 2148 行 | 按命令族拆 `protocol/jdwp/commands/{thread,breakpoint,stack,variable,event}.ts`；`JDWPClient` 组合委托 |
| `protocol/dlv/client.ts` | 1330 行 | 继续扩 `protocol/dlv/api/*`，client 仅编排 |
| `daemon/server.ts` | 1048 行 | 拆 `daemon/sessions.ts`(会话注册)、`daemon/handlers.ts`(IPC 请求处理)、`daemon/event-buffer.ts` |

- 原则：case/方法体原样搬移，`Parameters<>`/`ReturnType<>` 自动派生委托签名，避免手写参数漂移。
- 每步独立提交，`typecheck` + 全量单测必须与基线一致（0 行为差异）。

### 6.2 协议命名收敛（RW-8）

- 规范名定为 **`py-debug`**（与目录一致）；`debugpy` 保留为兼容 alias，`registerProtocol("debugpy", ...)` 标注 `@deprecated` 并在 `capabilities()`/help 中提示首选 `py-debug`。
- 文档 `docs/architecture/protocols.md` 与 README 协议矩阵同步；新增单测断言两别名指向同一实现且 `py-debug` 为推荐名。

---

## 7. WS5 · 语言/平台 perf 覆盖 P2（RW-9）

按 `existing-language-tool-coverage-design.md` §六 的 P2 表分批落地，全部 `external`/探测式，五件套，缺件 skip。分组与落点：

| 类别 | 能力 | 落点 |
| --- | --- | --- |
| macOS | `native.sample`、`native.atos`、`native.instruments.import`、`native.dtrace` | `tools/macos.ts`、`parsers/macos/*` |
| Windows/.NET | `dotnet.etw.import`、PerfView/ETW 预检 | `tools/etw.ts`、`diagnostics/doctor.ts` |
| 商业工具 | `jvm.jmc.import`、`native.vtune.import`、`php.blackfire.import`（仅探测/导入） | `parsers/external/*` |
| JVM 高级 | `jvm.jol`、`jvm.jhsdb`、`jvm.nmt.diff` | `tools/jvm-extra.ts`、`types/jvm.ts` 扩展 |
| 其他高级 | `go.trace.events`、`go.escape`、`node.clinic`、`node.0x`、`profile.merge`、`native.sanitizers` | 按语言 `tools/*`、`parsers/*` |

- 调试侧补齐（.NET/Ruby/PHP 协议级 e2e、LLDB objc/swift/rust e2e、通用 DAP 入口评估）同批纳入，采用「探测优先、缺件跳过、负向常绿」。
- 每个新能力登记 `platforms`/`requires`/`maturity:"external"`/`fallback`；`doctor.probePlatformCapabilities()` 覆盖 ptrace/perf_event/ETW/Instruments 探测。

---

## 8. WS6 · CLI 与 SDK 契约收敛（RW-10 / RW-11 / RW-12）

### 8.1 CLI 参数收敛阶段二/三（RW-10）
按 `cli-command-parameter-refinement.md`：
- 阶段二（输出与全局选项）：`--view <preset>`、统一 `--format {text,json,md,html}` + `--output <path>`（保留旧别名 deprecated）、主 CLI NDJSON 事件流（与 WS1 的 CLI 事件契约统一）、`debug` 端口默认按协议显示、`stop` 位置参数与 `--session` 冲突提示。
- 阶段三（命令树大版本）：顶层命令收敛为 `session/exec/break/inspect/daemon/output/perf/version`，`step`/`frame`/`info` 去位置参数歧义，perf 命名空间重整，旧命令保留 alias 一个版本。

### 8.2 SDK API 收敛 Batch 3 / Phase 2（RW-11，破坏性）
按 `phase2-api-convergence-design.md` Batch 3 与 `sdk-api-style-refinement.md` Phase 2：
- 移除两个索引签名、`DebugEvent` 判别联合化、`config` strict 收口、Python 门面 `assert/watch` 等价物。
- **版本策略**：合入即 bump major，发布迁移说明 + 提供 codemod（如 `scripts/codemod/v3.ts`），旧符号 deprecated 一版后移除；CI 增加「双版本兼容」快照。

### 8.3 覆盖率门禁与 monorepo（RW-12）
- 在 `vitest.config.ts` 设阈值（建议 statements 75%/branches 65%/functions 75%/lines 75%），CI 不达标失败；按模块分批补测。
- 评估 `perf` 独立 workspace 包、`clients/python` 纳入统一 monorepo（先出评估结论与迁移清单，再分步执行）。

---

## 9. 实施顺序与提交节点

依赖拓扑（全部在本阶段完成，按序推进）：

```
WS1 输出类型化 ──┐
WS4 结构治理 ────┼─(独立并行，行为保持)
WS2 追踪收口 ────┘
        └─> WS3 Phase5/6（trace.run 依赖 WS2 perf 后端；Phase5 依赖 WS4 后文件更稳）
                └─> WS5 覆盖 P2（复用 WS2/WS3 工具层与 registry）
                        └─> WS6 CLI/SDK 契约收敛（最后，含 major 破坏性）
```

| 序 | 提交 | 内容 |
| --- | --- | --- |
| 1 | `refactor(perf): type render registry and outputKind` | RW-1 |
| 2 | `refactor(perf): unify bpftrace and bcc tool layer` | RW-2、RW-3 |
| 3 | `feat(perf): add ftrace multi-backend registry` | RW-4 |
| 4 | `refactor(sdk): split debugger facade` | RW-7（debugger.ts） |
| 5 | `refactor(jdwp,dlv,daemon): split oversized clients` | RW-7（其余） |
| 6 | `refactor(protocol): converge debugpy to py-debug` | RW-8 |
| 7 | `feat(perf): native semantics for dump/hang/diff/trace` | RW-5 |
| 8 | `feat(perf): advanced and external tools` | RW-6、RW-9 |
| 9 | `feat(cli): parameter convergence stage 2-3` | RW-10 |
| 10 | `feat(sdk)!: api convergence batch 3` | RW-11（major） |
| 11 | `chore: coverage gate and workspace evaluation` | RW-12 |

---

## 10. 统一验证策略

- 每提交必过：`npm run typecheck && npm run lint && npm test`。
- 一致性守护单测：catalog ↔ recipes ↔ dispatch ↔ REMOTE_SUPPORT ↔ 工具定义 ↔ `PERF_RESULT_KINDS` ↔ 渲染 registry 全覆盖。
- e2e：`npm run test:e2e` / `npm run test:daemon-e2e`；探测优先、缺件 skip、负向常绿。
- 行为保持类（RW-1~RW-8）：改造前后对同一 fixture 的 Markdown/表格/JSON 输出做逐字节 diff。
- 破坏性项（RW-11）：双版本快照 + 迁移脚本自测 + major 版本号同步。
- 覆盖率：CI gate + 报告。

---

## 11. 影响面与风险

**影响面（新增）**：`src/perf/tools/{bpftrace,bcc,rr,macos,etw,jemalloc,pahole,numa}.ts`、`src/perf/analysis/native/ftrace-backends.ts`、`src/perf/parsers/{native,external,macos}/*`、`src/sdk/debugger/*`、`src/protocol/jdwp/commands/*`、`src/daemon/{sessions,handlers,event-buffer}.ts`。

**影响面（修改）**：`catalog/definition.ts`、`catalog/capabilities/*`、`recipes.ts`、`dispatch.ts`、`dispatch/handlers/*`、`output/markdown/{registry,index,sections}.ts`、`analysis/native/{index,ftrace-ops}.ts`、`analysis/syscall.ts`、`protocol/index.ts`、`debugger.ts`、多个 `__tests__`。

**风险与对策**：

| 风险 | 对策 |
| --- | --- |
| `outputKind` 收紧暴露历史漂移 | 先跑一致性测试列全非法值，按既有 P0 规则订正后收紧 |
| 渲染去猜测导致个别 kind 输出变化 | 逐字节回归 + `render-coverage` 覆盖全部 kind |
| bpftrace/bcc 合并改变权限/超时语义 | 统一工具层后对齐错误码与 consent，补齐五分支单测 |
| 多后端 ftrace 降级路径复杂 | 单点封装 + 选择器纯函数 + fixture 锁定 |
| 大文件拆分引入循环依赖 | 分层审查 + `typecheck` 兜底；纯搬移逐步提交 |
| Phase 5/6 放宽 runtimes 与收窄冲突 | 以最终实现为准更新 catalog，一致性单测守护 |
| RW-11 破坏性变更 | major bump + codemod + 双版本快照 + 迁移文档 |

---

## 12. 文档同步

- `docs/README.md` 计划索引登记本文档。
- `docs/perf/README.md` 增补 RW-4/RW-5/RW-6/RW-9 新能力与后端说明。
- `docs/architecture/protocols.md`、`docs/architecture/perf-domain.md`、`docs/architecture/cli-commands.md` 随 RW-8/RW-5/RW-10 更新。
- `docs/guides/errors.md` 与新错误码/退出码同步。
