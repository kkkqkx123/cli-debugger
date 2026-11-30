# 性能分析语言覆盖分析与扩展设计

日期：2026-11-30
范围：`src/perf/` 能力域的语言覆盖现状、扩展接入点，以及其他语言的集成方案
关联：`docs/perf/design.md`、`docs/perf/README.md`、`docs/perf/integration.md`、`docs/perf/roadmap.md`

## 1. 结论摘要

项目的性能分析能力**不是按“语言”建模，而是按“运行时 / 分析通道”建模**。运行时枚举定义在 `src/perf/types.ts`：

```typescript
export type PerfRuntime = "jvm" | "go" | "python" | "js" | "native" | "unknown";
```

当前实际覆盖 5 类运行时：

| Runtime | 覆盖语言 | 主要工具链 | 采集通道 |
|---|---|---|---|
| `jvm` | Java、Kotlin、Scala、Groovy 等 JVM 语言 | jps / jmap / jstack / jstat / jcmd / JFR / async-profiler / jinfo / jhsdb / jattach / NMT | JDK Attach、JMX、JFR streaming |
| `go` | Go | pprof（HTTP）、runtime/trace、fgprof、go test bench | HTTP 端点，天然支持远程 |
| `python` | CPython | py-spy、cProfile/pstats、tracemalloc、pyinstrument、scalene、line_profiler、viztracer | ptrace attach 或启动包装 |
| `js` | JavaScript / TypeScript（Node.js / V8） | `--cpu-prof`、`--heap-prof`、`--trace-gc`、CDP Profiler/HeapProfiler、诊断报告、事件循环指标 | CDP WebSocket |
| `native` | **兜底**：C/C++/Rust/Swift/Zig 以及所有未被识别的语言 | perf、valgrind（memcheck/callgrind/cachegrind/massif/helgrind/drd）、heaptrack、gperftools、strace/ltrace/bpftrace、gdb、addr2line | 系统调用 / ptrace / 进程包装 |

语言到运行时的识别在 `src/perf/target.ts` 的 `detectRuntime()`：`java|kotlin|scala|jdk` → `jvm`，`python` → `python`，`node|nodejs` → `js`，`go|golang` → `go`，**其余一律落到 `native`**。因此 .NET、Ruby、PHP、Deno/Bun、PyPy、Erlang 等当前只是被当成“原生进程”：可拿到通用的 perf / valgrind / 系统指标，但拿不到语言语义（GC、对象直方图、运行时堆、语言级调用栈解释）。

调试侧已支持 JDWP / Dlv / LLDB / DebugPy / JsDebug 五种协议（`src/protocol/index.ts`），性能侧的语言矩阵与之一一对应，**不存在“已支持调试但未支持性能”的语言**。因此本报告中的“其他语言”，指这 5 类运行时之外、尚未建模的语言。

## 2. 覆盖模型

### 2.1 运行时分派

`PerfTarget` 由 `TargetResolver` 统一解析（`src/perf/target.ts`），协议客户端只通过可选接口 `PerfCapable.resolvePerfTargetHint()` 上报线索（`src/perf/capability.ts`）：

```typescript
export interface PerfTargetHint {
  port?: number;
  launchPid?: number;
  cdpPort?: number;
  pprofEndpoint?: string;
  jmxEndpoint?: string;
  host?: string;
  name?: string;
  runtime?: PerfRuntime;
  source?: PerfTargetSource;
}
```

已实现的协议侧线索：

| 协议 | 线索来源 | 返回内容 |
|---|---|---|
| JDWP | `JDWPClient.resolvePerfTargetHint()` | `port` + `runtime: "jvm"` |
| Dlv | `ProcessPid` RPC | `launchPid` + `runtime: "go"` |
| LLDB | bridge `GetProcessID()` / attach PID | `launchPid` 或 `name` + `runtime: "native"` |
| DebugPy（DAP） | DAP `process` 事件 | `launchPid` + `runtime: "python"` |
| JsDebug | CDP inspector 端口 | `launchPid` / `cdpPort` + `runtime: "js"` |

### 2.2 工具注册与执行

工具通过 `PerfTool` 契约插件化（`src/perf/interface.ts`）注册到 `src/perf/registry.ts`：

```typescript
export interface PerfTool {
  name: string;
  platforms: string[];
  overhead: PerfOverhead;
  check(options?: ToolCheckOptions): Promise<ToolAvailability>;
  run(request: ToolRequest): Promise<CommandResult>;
}
```

普通外部命令可用 `createCommandTool()` 一行接入（`src/perf/tools/command-tool.ts`）；需要结构化处理的工具在 `src/perf/tools/*.ts` 中单独封装。默认工具在 `src/perf/index.ts` 的 `DEFAULT_TOOLS` 中自动注册。

### 2.3 组合 API 按运行时分支

`performanceCheckup`、`cpuProfile`、`memoryProfile`、`gcAnalysis`、`heapDiff`、`hang`、`lock` 内部均为 `if (runtime === ...)` 分支：

| 组合 API | 覆盖的运行时 | 其余运行时行为 |
|---|---|---|
| `cpuProfile` | jvm / go / python / js | 回退 perf（native） |
| `memoryProfile` | jvm / go / js | Python 抛 `NotImplemented`；native 需显式启动命令走 massif |
| `gcAnalysis` | jvm / js / go | 其余返回 `GC_NOT_APPLICABLE`，Go 指标为占位值 |
| `checkup` | jvm / go / python / js | 其余走 `collectNative`，线程转储记为降级 |

### 2.4 能力边界（现状缺口）

- `native` 没有独立线程转储工具，`checkup` 直接记录降级项。
- Python 带外内存分析未实现，`memoryProfile` 抛 `NotImplemented`；`tracemalloc` 需代码内插桩。
- Go 的 GC 指标是占位值，尚未抓取 `runtime/metrics`。
- Node 的 GC 分析需要已有 `--trace-gc` 日志，不能在线采样。
- Rust 没有任何 Rust 专属能力（`cargo flamegraph`、`pprof-rs`、`criterion`、`tokio-console`），只能共用 native 的 perf/valgrind 路径。
- `.NET / Ruby / PHP / Deno / Bun / PyPy / Erlang` 被静默归类为 native 或 unknown，工具探测失败时仅给出通用建议。

## 3. 覆盖分析：语言视角

### 3.1 已获得语义化支持的语言

| 语言 | 支持程度 | 说明 |
|---|---|---|
| Java / Kotlin / Scala | 完整 | 堆、线程、GC、JFR、async-profiler、NMT |
| Go | 完整 | CPU / heap / goroutine / block / mutex / trace，支持远程 |
| Python | CPU / 线程完整 | 内存仅支持包装式 cProfile / tracemalloc，带外内存缺失 |
| JavaScript / TypeScript | 运行时完整 | CPU / 堆 / 诊断报告 / 事件循环；GC 依赖日志 |
| C / C++ | 通用 | perf / valgrind / heaptrack / strace / gdb / 符号化 |
| Rust / Swift / Zig | 仅通用 | 仅有 native 通用能力，无语言专属工具 |

### 3.2 落入 native 兜底但缺语义的语言

| 语言 | 当前被识别为 | 缺失能力 | 合理通道 |
|---|---|---|---|
| Rust | native | pprof 端点、cargo flamegraph、criterion、tokio-console、DHAT | 端点 + 包装 + 转储 |
| .NET / C# / F# | native | EventPipe、dotnet-monitor、GCDump、SOS 直方图 | 端点 + 包装 + 转储 |
| Ruby | native | rbspy、stackprof、ruby-prof、memory_profiler | attach + 包装 |
| PHP | native | phpspy、php-spx、XHProf/Tideways、Xdebug(cachegrind) | attach + 扩展 |
| Dart / Flutter | native | VM Service Protocol | 端点 |
| Erlang / Elixir | native | recon / eprof / fprof / observer | 分布式 RPC |
| Deno / Bun | native（未被 `js` 识别） | V8 inspector / CDP | 端点 |
| PyPy | native（未被 `python` 识别） | py-spy 不支持，需要 PyPy 专属通道 | 包装 / 端点 |

### 3.3 识别缺陷

- `node|nodejs` 不包含 `deno|bun`，二者会被误判为 native。
- `python` 不包含 `pypy`，PyPy 会被误判为 native。
- 编译型语言（Rust/C++）的进程 cmdline 通常不含语言名，**不能依赖正则识别**，必须通过显式 `--runtime`、协议线索或端点探测确定。
- 未识别的语言应显式产出 `degradation`，而不是静默走 native 后“成功返回空结果”。

## 4. 扩展接入点

新增一门语言，需要按需触碰以下位置：

| 序号 | 接入点 | 文件 | 作用 |
|---|---|---|---|
| 1 | Runtime 枚举 | `src/perf/types.ts` | 新增 `rust` / `dotnet` / `ruby` / `php` 等 |
| 2 | 运行时识别 | `src/perf/target.ts` | 扩展 `detectRuntime()` 正则 |
| 3 | 端点分类 | `src/perf/target.ts` | 扩展 `byEndpoint()` / `remoteTarget()` 的 kind |
| 4 | 预设 | `src/perf/presets.ts` | 默认端口、超时、采样间隔 |
| 5 | 工具注册 | `src/perf/index.ts` + `src/perf/tools/*` | `createCommandTool` 或自定义 `PerfTool` |
| 6 | 解析器 | `src/perf/parsers/*` | 归一到统一数据模型 |
| 7 | 高层 API | `src/perf/api/<lang>.ts` | 提供 `<Lang>Profiler` 门面 |
| 8 | 组合 + CLI + 协议线索 | `src/perf/compose/*`、`src/cli/perf.ts`、`src/protocol/*/client.ts` | 让自动分派、命令组与会话联动生效 |

## 5. 集成模式

新增语言时，按采集通道选择模式，成本与远程能力差异明显：

| 模式 | 典型代表 | 适合语言 | 复用点 | 远程能力 |
|---|---|---|---|---|
| A. 运行时端点（HTTP / WS / RPC） | Go pprof、Node CDP、JMX、Dart VM Service、dotnet-monitor、BEAM RPC | 有内置诊断端点的现代运行时 | `byEndpoint` + `PerfTargetHint` | 强 |
| B. attach 采样（ptrace 类） | py-spy、async-profiler、perf、rbspy、phpspy | Ruby / PHP / C++ | 复制 `PythonProfiler` 模式 | 需在目标主机执行 |
| C. 启动包装 | cProfile、pyinstrument、scalene、valgrind、`node --cpu-prof`、`dotnet-trace`、`cargo flamegraph` | 无 attach 权限或需全量采样 | `runner.runAsync` + 产物解析 | 经 daemon / SSH |
| D. 转储后处理 | JFR、.hprof、perf.data、.cpuprofile、.nettrace、cachegrind | 离线 / 生产事后分析 | 新增 parser，复用统一模型 | 产物需回传 |
| E. 进程内插桩 | tracemalloc、objgraph、DHAT、criterion、ruby-prof | 精确定位但需改代码 | 包装启动或记录 `degradation` | 弱 |

## 6. 其他语言接入建议

### 6.1 P1（收益高、可复用现有通道）

| 语言 | 新增 runtime | 主通道 | 核心工具 | 复用资产 |
|---|---|---|---|---|
| Rust | `rust`（或 native + 语言标签） | A + C + D | pprof-rs、cargo flamegraph、criterion、tokio-console、DHAT | `parsers/pprof.ts`、`CpuProfiler`、`parsers/perf-report.ts` |
| .NET | `dotnet` | A + C + D | dotnet-monitor、dotnet-trace、dotnet-counters、dotnet-dump、dotnet-gcdump、BenchmarkDotNet | speedscope 折叠栈、`GcAnalysisResult` |
| Ruby | `ruby` | B + C | rbspy、stackprof、ruby-prof、memory_profiler、Vernier | `PythonProfiler` 结构、speedscope、callgrind 解析 |
| PHP | `php` | B + C + D | phpspy、php-spx、XHProf/Tideways、Xdebug | `parsers/cachegrind.ts`、折叠栈模型 |

**Rust**：首选 `pprof-rs` 暴露 `/debug/pprof`，可直接复用 Go 的 HTTP 抓取与 pprof 解析；CPU 火焰图用 `cargo flamegraph`（底层 perf）；基准用 `criterion`；内存用 DHAT / heaptrack；异步运行时用 `tokio-console`（gRPC）。

**.NET**：首选 `dotnet-monitor` HTTP API（`/metrics`、`/trace`、`/gcdump`），天然支持远程；本地用 `dotnet-trace`（EventPipe → speedscope）、`dotnet-counters`（在线 GC/CPU 指标）、`dotnet-dump` + SOS（`dumpheap -stat` → 对象直方图）、`dotnet-gcdump`。调试侧已有通用 DAP 客户端，只需扩展 `runtimeName` 映射。

**Ruby**：`rbspy` 的 `dump` / `record` 与 py-spy 同构，可直接复制 `PythonProfiler` 结构；`stackprof` 与 `ruby-prof` 作为包装通道；`ruby-prof --printer=callgrind` 可复用现有 callgrind 解析器。

**PHP**：`phpspy` 以 ptrace 采样输出折叠栈；`php-spx` / `XHProf` / `Tideways` 为扩展式采集；**Xdebug profiler 输出即 cachegrind 格式**，可直接复用 `parsers/cachegrind.ts`，是最低成本的切入点。

### 6.2 P2（端点型，补齐覆盖面）

| 语言 | 新增 runtime | 主通道 | 核心工具 |
|---|---|---|---|
| Dart / Flutter | `dart` | A | Dart VM Service Protocol（CPU samples / allocation profile） |
| Erlang / Elixir | `beam` | A | recon / eprof / fprof / observer，分布式 Erlang RPC |
| Swift / Objective-C | 复用 `native` | C + D | xctrace、sample、spindump |
| Deno / Bun | 复用 `js` | A | V8 inspector / CDP |

### 6.3 长尾

Lua/LuaJIT（`-jv/-jp`）、R（`Rprof` / profvis）、Julia（`Profile` 标准库）、Haskell（`-prof` + eventlog）、Zig（perf）。这些语言建议先以包装或插桩模式做最小接入，或在报告中显式列为降级项，不进入主路径。

## 7. 架构改进建议

当前每新增一门语言，需要同时修改 `checkup / cpu-profile / memory-profile / gc-analysis / heap-diff / hang / lock` 等多处 `if (runtime === ...)`，容易漏改且难以测试。建议在 P1 之前引入**运行时 Provider 注册表**：

```typescript
export interface RuntimeProfilerProvider {
  runtime: PerfRuntime;
  detect?(target: PerfTarget): Promise<boolean>;
  cpu?(target: PerfTarget, options: ProfileOptions): Promise<CpuProfile | null>;
  memory?(target: PerfTarget, options: MemoryOptions): Promise<MemoryProfile | null>;
  gc?(target: PerfTarget, options: GcOptions): Promise<GcAnalysisResult | null>;
  threads?(target: PerfTarget, options: ThreadOptions): Promise<ThreadDumpLike | null>;
  offCpu?(target: PerfTarget, options: ProfileOptions): Promise<OffCpuProfile | null>;
}
```

组合 API 改为“先查 provider，再回退到现有分支”，新增语言的改动从 8 处收敛到 2～3 处。该改造由现有 `compose` 测试兜底，可作为独立里程碑实施。

同时建议：

1. 先修正识别缺陷（`deno|bun` → js、`pypy` → python），未支持语言显式产出降级，而非静默 native。
2. 优先接入“已有解析器可复用”的语言：Rust（pprof）、PHP（cachegrind）、.NET（speedscope）、Dart（speedscope / VM JSON）。
3. 按通道分层提供远程能力：端点型优先；ptrace 型必须经 daemon / SSH 在目标主机执行，并复用 `degradation + suggestions` 机制。

## 8. 优先级结论

| 优先级 | 语言 | 理由 |
|---|---|---|
| P1 | Rust | 编译型语言中生态最成熟，pprof-rs 可复用 Go 全链路 |
| P1 | .NET | 企业使用面广，dotnet-monitor 提供完整远程端点 |
| P1 | Ruby | rbspy 与 py-spy 同构，复制成本低 |
| P1 | PHP | Xdebug 输出可直接复用 cachegrind 解析器 |
| P2 | Dart / Flutter | VM Service 端点模型清晰，与 CDP 同构 |
| P2 | Erlang / Elixir | 需要分布式 RPC，模型差异较大 |
| P3 | 长尾语言 | 先降级披露，不做专属实现 |

P1 的细化设计见 `docs/plan/2026-11-30-perf-p1-language-integration-design.md`。
