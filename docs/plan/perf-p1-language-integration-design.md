# P1 语言性能分析集成细化设计（Rust / .NET / Ruby / PHP）

日期：2026-11-30
范围：在现有 `src/perf/` 能力域中新增 Rust、.NET、Ruby、PHP 四类运行时
前置：`docs/analysis/2026-11-30-perf-language-coverage-analysis.md`
关联：`docs/perf/design.md`、`docs/perf/integration.md`、`docs/perf/roadmap.md`

## 1. 目标与非目标

### 1.1 目标

1. 将 Rust、.NET、Ruby、PHP 从 `native` 兜底提升为具备语言语义的运行时，覆盖 CPU、内存、线程/GC 三类核心能力。
2. 复用现有统一模型（`CpuProfile`、`MemoryProfile`、`HistogramResult`、`GcAnalysisResult` 等），不新增第二套数据模型。
3. 支持三种执行位置：本机、daemon、SSH（`LocalCommandRunner` / `DaemonCommandRunner` / `SshCommandRunner`）。
4. 对不可用能力显式返回带修复建议的 `PerfError` 或 `degradation`，禁止空结果冒充成功。

### 1.2 非目标

1. 不修改 `DebugProtocol` 核心接口；只在客户端新增 `PerfCapable` 方法。
2. 不引入新的 IPC 帧格式；复用现有 `perf.run` / `perfArtifact` 通道。
3. 不做在线可视化前端；复用 `visualize.ts` 的 speedscope / flamegraph 产物。
4. 不覆盖 GPU、eBPF 深度定制与商业工具（PerfView、MAT、JMC）集成。

## 2. 总体设计

### 2.1 运行时枚举与识别

`src/perf/types.ts`：

```typescript
export type PerfRuntime =
  | "jvm"
  | "go"
  | "python"
  | "js"
  | "rust"
  | "dotnet"
  | "ruby"
  | "php"
  | "native"
  | "unknown";
```

`src/perf/target.ts` 的 `normalizeRuntime()` 与 `detectRuntime()` 同步扩展：

```typescript
// detectRuntime additions. Compiled languages cannot be inferred from a
// stripped binary name, so explicit --runtime or an endpoint hint wins.
if (/\brustc?\b|\bcargo\b/.test(haystack)) return "rust";
if (/\bdotnet\b|\bclr\b|\bw3wp\b/.test(haystack)) return "dotnet";
if (/\bruby\b|\bbundle\b|\brails\b|\bpuma\b|\bsidekiq\b|\bunicorn\b/.test(haystack)) return "ruby";
if (/\bphp\b|php-fpm|\bcomposer\b|\bartisan\b/.test(haystack)) return "php";
```

识别顺序要求：`dotnet` / `ruby` / `php` 放在 `native` 兜底之前；Rust 编译产物无法靠进程名可靠识别，必须支持：

1. CLI 显式 `--runtime rust`；
2. 协议线索 `PerfTargetHint.runtime = "rust"`；
3. `pprofEndpoint` 探活成功（`/debug/pprof/` 响应）。

### 2.2 运行时 Provider 注册表（P1.0 基础设施）

新增 `src/perf/runtime/` 目录，把“按 runtime 分派”从多处 `if/else` 收敛为注册表：

```typescript
// src/perf/runtime/provider.ts
export interface RuntimeProfilerProvider {
  runtime: PerfRuntime;
  detect?(target: PerfTarget): Promise<boolean>;
  cpu?(target: PerfTarget, options: ProfileOptions): Promise<CpuProfile | null>;
  memory?(target: PerfTarget, options: MemoryOptions): Promise<MemoryProfile | null>;
  gc?(target: PerfTarget, options: GcOptions): Promise<GcAnalysisResult | null>;
  threads?(target: PerfTarget, options: ThreadOptions): Promise<ThreadDumpLike | null>;
  offCpu?(target: PerfTarget, options: ProfileOptions): Promise<OffCpuProfile | null>;
}

export function registerRuntimeProvider(provider: RuntimeProfilerProvider): void;
export function resolveRuntimeProvider(runtime: PerfRuntime): RuntimeProfilerProvider | undefined;
```

约定：

1. `src/perf/runtime/index.ts` 在模块加载时注册内置 provider，与 `registerPerfTool` 同模式。
2. `compose/cpu-profile.ts`、`compose/memory-profile.ts`、`compose/gc-analysis.ts`、`compose/checkup.ts` 改为“先查 provider，未命中再回退现有分支”。
3. 现有 jvm / go / python / js 分支保留，避免一次性大改；新语言只走 provider。
4. Provider 内部仍调用 `api/<lang>.ts` 的高层类，保持分层不变。

### 2.3 数据模型扩展

| 模型 | 扩展 |
|---|---|
| `CpuProfile.tool` | 增加 `"pprof-rs"`、`"cargo-flamegraph"`、`"dotnet-trace"`、`"rbspy"`、`"phpspy"`、`"php-spx"` |
| `MemoryProfile.tool` | 增加 `"dotnet-gcdump"`、`"dhat"`、`"php-spx"`、`"ruby-memory-profiler"` |
| `CallProfile.tool` | 增加 `"criterion"`、`"ruby-prof"` |
| `PerfTarget` | 增加可选 `dotnetMonitorEndpoint?: string`、`language?: string` |
| `PerfTargetHint` | 增加可选 `dotnetMonitorEndpoint?: string` |
| `PerfConfig` | 增加可选 `dotnetMonitorEndpoint?: string`、`rubySampler?: "rbspy" \| "stackprof"` |

所有新增字段为可选，保证既有调用不受影响。

### 2.4 端点分类扩展

`TargetResolver.byEndpoint()` / `remoteTarget()` 增加 kind：

| 端点 | scheme / 形态 | 解析结果 |
|---|---|---|
| .NET | `dotnet-monitor://host:port` | `runtime: "dotnet"`，写入 `dotnetMonitorEndpoint` |
| Rust | `http://host:port/debug/pprof/` | `runtime: "rust"`，复用 `pprofEndpoint` |

`.NET` 也允许直接传 `http(s)://host:port`，但必须配合 `--runtime dotnet`，避免与 Go pprof 混淆。

### 2.5 CLI 约定

新增命令统一挂在 `dap perf` 下，复用 `targetFlags()` 的 `--pid / --endpoint / --remote / --runtime / --json / --output-file / --yes`。新增 `--runtime` 选项，取值 `auto|rust|dotnet|ruby|php`。

| 语言 | 专属命令 | 通用命令是否自动生效 |
|---|---|---|
| Rust | `rust-cpu`、`rust-heap`、`rust-flame`、`rust-bench` | `cpu` / `memory` / `checkup` 是 |
| .NET | `dotnet-cpu`、`dotnet-heap`、`dotnet-gc`、`dotnet-threads`、`dotnet-counters`、`dotnet-dump` | `cpu` / `memory` / `gc` / `checkup` 是 |
| Ruby | `ruby-cpu`、`ruby-dump`、`ruby-memory`、`ruby-instrument` | `cpu` / `checkup` 是 |
| PHP | `php-cpu`、`php-dump`、`php-memory`、`php-xdebug` | `cpu` / `memory` / `checkup` 是 |

### 2.6 配置与安全

`src/types/config.ts` 的 `PerfConfigSchema` 增加：

```typescript
dotnetMonitorEndpoint: z.string().optional(),
rubySampler: z.enum(["rbspy", "stackprof"]).optional(),
```

环境变量白名单扩展：`DEBUGGER_PERF_DOTNET_MONITOR`、`DEBUGGER_PERF_RUBY_SAMPLER`。

`src/perf/security.ts` 增加工具开销等级：

| 工具 | 开销 | 门禁 |
|---|---|---|
| pprof-rs / rust pprof HTTP | low | 无 |
| cargo flamegraph（perf 底层） | medium | 需 perf 权限 |
| dotnet-trace / dotnet-counters | low | 无 |
| dotnet-dump / dotnet-gcdump | high | `--yes` + `allowDestructive` |
| rbspy / phpspy | low～medium | 需 ptrace 权限 |
| stackprof / ruby-prof / memory_profiler | medium | 包装运行 |
| Xdebug profiler | high | `--yes`，禁止默认开启 |

### 2.7 远程与 daemon

| 语言 | 本机 | daemon | SSH | 说明 |
|---|---|---|---|---|
| Rust | pprof HTTP / 包装 | 支持 | 支持 | 端点型天然远程 |
| .NET | dotnet-monitor / diagnostics socket | 支持 | 支持 | monitor 走 HTTP，trace 走诊断端口 |
| Ruby | rbspy attach | 支持 | 支持 | attach 必须在目标主机执行 |
| PHP | phpspy attach / Xdebug 文件 | 支持 | 支持 | 产物经 `perfArtifact` 回传 |

ptrace 类工具在容器内需要 `SYS_PTRACE` 且与目标处于同一 PID namespace；失败时返回降级建议，不静默回退。

## 3. Rust

### 3.1 能力矩阵

| 能力 | 工具 | 通道 | 说明 |
|---|---|---|---|
| CPU | pprof-rs `/debug/pprof/profile?seconds=N` | A | 复用 Go 的 HTTP 抓取与 pprof 解析 |
| CPU 火焰图 | `cargo flamegraph --pid <pid>` | C | 底层 perf / dtrace，产出 SVG |
| 堆 | pprof-rs `/debug/pprof/heap`（jemalloc） | A | 复用 pprof heap 解析 |
| 内存分配轨迹 | DHAT（`valgrind --tool=dhat` 或 `dhat-rs`） | C + D | 输出 dhat JSON |
| 基准 | `cargo bench` + `criterion` | C + D | 读取 `target/criterion/**/estimates.json` |
| 异步任务 | `tokio-console` gRPC | A | 需目标接入 `console-subscriber`，P1.1 可选 |
| 线程快照 | gdb / `perf` 采样栈 | B | 复用 `NativeProfiler.gdbStack()` |

### 3.2 目标解析

- 复用 `PerfTarget.pprofEndpoint`；`PerfTargetHint` 增加 `{ pprofEndpoint, runtime: "rust" }`。
- `tools/go-pprof.ts` 的 `ensurePprofTarget()` 当前只允许 `go | native | unknown`，需扩展为允许 `rust`。
- 显式入口优先级：`--endpoint` > `--pid` + 端口探测 > `--runtime rust` 提示。
- 无法从二进制名识别 Rust，文档中明确要求显式 `--runtime rust` 或提供 pprof 端点。

### 3.3 工具封装

新增 `src/perf/tools/rust.ts`：

```typescript
export async function probeRustPprof(endpoint: string, timeoutMs?: number): Promise<boolean>;
export async function runCargoFlamegraph(pid: number, options: { outputFile?: string; durationMs?: number }): Promise<{ file: string }>;
export async function runCriterionBench(cwd: string, options: { timeout?: number }): Promise<CommandResult>;
export async function runDhat(command: string[], options: { outputFile?: string }): Promise<{ file: string }>;
```

说明：

1. `probeRustPprof` 复用 `probePprofEndpoint()`。
2. `runCargoFlamegraph` 通过 `LocalCommandRunner.run()` 调用 `cargo flamegraph --pid`，`rawArgs` 仅用于透传用户参数，仍不经 shell。
3. `runCriterionBench` 运行 `cargo bench --no-fail-fast`，随后扫描 `target/criterion`。
4. `runDhat` 复用 valgrind 工具封装的进程包装逻辑。

### 3.4 解析器

| 文件 | 输入 | 输出 |
|---|---|---|
| 复用 `parsers/pprof.ts` | pprof top 文本 | `GoProfile` → 归一为 `CpuProfile` / `MemoryProfile` |
| 新增 `parsers/criterion.ts` | `estimates.json` | `CallProfile`（function / mean / median / throughput） |
| 新增 `parsers/dhat.ts` | dhat JSON | `MemoryProfile`（topAllocs + timeline） |

### 3.5 高层 API

新增 `src/perf/api/rust.ts`：

```typescript
export class RustProfiler {
  constructor(options?: { config?: Partial<PerfConfig> });
  async detect(target: PerfTarget): Promise<{ endpoint: string; enabled: boolean }>;
  async cpu(target: PerfTarget, options?: { durationMs?: number }): Promise<CpuProfile>;
  async heap(target: PerfTarget, options?: { top?: number }): Promise<MemoryProfile>;
  async flamegraph(pid: number, options?: { outputFile?: string }): Promise<{ file: string; foldedStacks: string[] }>;
  async bench(cwd?: string): Promise<CallProfile>;
  async dhat(command: string[], options?: { outputFile?: string }): Promise<MemoryProfile>;
}
```

### 3.6 组合与 CLI

- `runtime/rust.ts` provider 注册 `cpu` / `memory` / `offCpu`。
- `cpuProfile` 命中 Rust 时优先 pprof-rs，失败且 `perf` 可用时回退 `CpuProfiler`。
- `memoryProfile` 命中 Rust 时优先 pprof-rs heap，`--command` 时回退 DHAT。
- `checkup` 对 Rust 填充 `cpu`、`memory`；线程段记录降级建议 `gdbStack`。
- CLI：`rust-cpu`、`rust-heap`、`rust-flame`、`rust-bench`。

### 3.7 降级与测试

- 未开 pprof：提示在程序中注册 `pprof::ProfilerGuard` 或启用 `pprof` 的 HTTP handler。
- 无 perf 权限：`cargo flamegraph` 失败时提示 `perf_event_paranoid` / `CAP_PERFMON`。
- 单元测试：`criterion.ts`、`dhat.ts` fixture；provider 分派。
- 集成测试：`tests/e2e/fixtures/rust/` 暴露 pprof 端点，验证 cpu / heap 全链路；无 cargo 时 skip。

## 4. .NET

### 4.1 能力矩阵

| 能力 | 工具 | 通道 | 说明 |
|---|---|---|---|
| CPU | `dotnet-trace collect --format speedscope` / dotnet-monitor `/trace` | A / C | EventPipe，跨平台 |
| 实时指标 | `dotnet-counters collect/monitor` / dotnet-monitor `/metrics` | A / C | CPU、GC、线程池、异常 |
| GC | `dotnet-counters` GC 计数器 | A / C | 归一为 `GcAnalysisResult` |
| 对象直方图 | `dotnet-dump` + SOS `dumpheap -stat` | C + D | 归一为 `HistogramResult` |
| 堆转储 | `dotnet-gcdump` / dotnet-monitor `/gcdump` | A + D | 对象类型统计 |
| 线程转储 | `dotnet-dump` + SOS `clrthreads` / `clrstack` | C + D | 归一为 `ThreadDump` |
| 基准 | BenchmarkDotNet 结果 | C + D | 读取 `BenchmarkDotNet.Artifacts` |

### 4.2 目标解析与端点

- 新增 `runtime: "dotnet"`。
- `PerfTarget` 增加 `dotnetMonitorEndpoint`；`PerfTargetHint` 同步增加。
- 端点解析：`dotnet-monitor://host:port` → `remoteTarget({ kind: "dotnet-monitor" })`；默认端口 `52323`，可通过配置覆盖。
- DAP 联动：`src/protocol/dap/client.ts` 的 `runtimeName` 映射增加 `"dotnet"`，`resolvePerfTargetHint()` 返回 `{ launchPid, runtime: "dotnet" }`。
- 本地诊断通道：Linux/macOS 读取 `/tmp/dotnet-diagnostic-*-socket`；容器需共享 `/tmp` 或设置 `DOTNET_DiagnosticPorts`。

### 4.3 工具封装

新增 `src/perf/tools/dotnet.ts`：

```typescript
export async function probeDotnetMonitor(endpoint: string, options?: { apiKey?: string; timeoutMs?: number }): Promise<{ enabled: boolean; version?: string }>;
export async function collectDotnetTrace(target: PerfTarget, options: { durationMs?: number; outputFile?: string; format?: "speedscope" | "nettrace" }): Promise<{ file: string }>;
export async function collectDotnetCounters(target: PerfTarget, options: { durationMs?: number; counters?: string[] }): Promise<{ rows: DotnetCounterSample[] }>;
export async function collectDotnetDump(target: PerfTarget, options?: { outputFile?: string }): Promise<{ file: string }>;
export async function collectDotnetGcDump(target: PerfTarget, options?: { outputFile?: string }): Promise<{ file: string }>;
```

约定：

1. `collectDotnetTrace` 优先调用 `dotnet-trace collect --process-id <pid> --format speedscope`；若不可用且配置了 monitor 端点，则走 HTTP `/trace`。
2. `collectDotnetCounters` 优先 `dotnet-counters collect --format json`；monitor 模式走 `/metrics`。
3. `collectDotnetDump` / `collectDotnetGcDump` 属高开销操作，必须经过 `allowDestructive` 与 `--yes` 双重门禁。
4. monitor 端点鉴权使用 `Authorization: Bearer <token>` 或 `X-ApiKey`，凭据只从配置/环境读取，不写入日志。

### 4.4 解析器

| 文件 | 输入 | 输出 |
|---|---|---|
| 新增 `parsers/speedscope.ts` | speedscope JSON | 折叠栈，供 `CpuProfile` 复用（Ruby/Dart 共用） |
| 新增 `parsers/dotnet-counters.ts` | counters JSON / CSV | `GcAnalysisResult` + 运行时指标 |
| 新增 `parsers/sos-histo.ts` | `dumpheap -stat` 文本 | `HistogramResult` |
| 新增 `parsers/sos-threads.ts` | `clrthreads` + `clrstack` 文本 | `ThreadDump` |

### 4.5 高层 API

新增 `src/perf/api/dotnet.ts`：

```typescript
export class DotnetProfiler {
  constructor(options?: { config?: Partial<PerfConfig> });
  async detect(target: PerfTarget): Promise<{ monitor: boolean; trace: boolean }>;
  async cpu(target: PerfTarget, options?: { durationMs?: number }): Promise<CpuProfile>;
  async gc(target: PerfTarget, options?: { durationMs?: number }): Promise<GcAnalysisResult>;
  async heap(target: PerfTarget, options?: { top?: number }): Promise<MemoryProfile>;
  async histogram(target: PerfTarget, options?: { top?: number }): Promise<HistogramResult>;
  async threads(target: PerfTarget): Promise<ThreadDump>;
  async counters(target: PerfTarget, options?: { durationMs?: number }): Promise<GcAnalysisResult>;
}
```

### 4.6 组合与 CLI

- `runtime/dotnet.ts` provider 注册 `cpu` / `memory` / `gc` / `threads`。
- `cpuProfile`：speedscope 折叠栈 → `CpuProfile(tool: "dotnet-trace")`。
- `memoryProfile`：优先 gcdump / SOS 直方图。
- `gcAnalysis`：counters GC 计数器 → `GcAnalysisResult`。
- `checkup`：填充 `memory`、`threads`、`gc`、`cpu`。
- CLI：`dotnet-cpu`、`dotnet-heap`、`dotnet-gc`、`dotnet-threads`、`dotnet-counters`、`dotnet-dump`。

### 4.7 降级与测试

- 未安装 dotnet-trace：提示 `dotnet tool install -g dotnet-trace` 或改用 dotnet-monitor。
- 诊断 socket 不可达：提示容器共享 `/tmp`、`DOTNET_DiagnosticPorts`、同用户运行。
- 单元测试：speedscope / counters / SOS fixture；端点解析。
- 集成测试：`dotnet new console` fixture，验证 trace → cpu、gcdump → histogram；无 dotnet SDK 时 skip。

## 5. Ruby

### 5.1 能力矩阵

| 能力 | 工具 | 通道 | 说明 |
|---|---|---|---|
| CPU 采样 | `rbspy record --format speedscope` | B | 与 py-spy 同构 |
| 栈快照 | `rbspy dump` / `rbspy snapshot` | B | 排查卡死 |
| CPU / Wall / 对象 | `stackprof --cpu\|--wall\|--object` | C | 包装运行 |
| 调用分析 | `ruby-prof`（可输出 callgrind） | C + D | 复用 callgrind 解析 |
| 内存 | `memory_profiler` / `Vernier` | C + D | 包装运行，输出文本 / JSON |

### 5.2 目标解析

- 新增 `runtime: "ruby"`。
- `detectRuntime()` 增加 Ruby 相关匹配。
- 无端点，依赖 PID；`--pid` 或协议线索 `launchPid`。
- ptrace 能力复用新的共享工具 `checkPtraceAttach()`：读取 `/proc/sys/kernel/yama/ptrace_scope`，检查 `CAP_SYS_PTRACE`。

### 5.3 工具封装与解析

新增 `src/perf/tools/ruby.ts`：

```typescript
export async function runRbSpyDump(pid: number, options?: { timeout?: number }): Promise<{ stdout: string }>;
export async function runRbSpyRecord(pid: number, options: { durationMs?: number; outputFile?: string }): Promise<{ file: string }>;
export async function runStackProf(command: string[], options: { mode?: "cpu" | "wall" | "object"; outputFile?: string }): Promise<{ file: string }>;
export async function runRubyProf(command: string[], options: { printer?: "callgrind"; outputFile?: string }): Promise<{ file: string }>;
export async function runMemoryProfiler(command: string[], options?: { outputFile?: string }): Promise<{ stdout: string }>;
```

解析器：

| 文件 | 输入 | 输出 |
|---|---|---|
| 新增 `parsers/rbspy.ts` | `rbspy dump` 文本 | `ThreadDump` 风格结构 |
| 新增 `parsers/stackprof.ts` | stackprof dump / 文本 | `CpuProfile` |
| 复用 `parsers/callgrind.ts` | `ruby-prof --printer=callgrind` | `CallProfile` |
| 复用 `parsers/speedscope.ts` | rbspy speedscope | `CpuProfile` |

### 5.4 高层 API、组合与 CLI

新增 `src/perf/api/ruby.ts`：`RubyProfiler` 提供 `detect`、`cpu`、`dump`、`memory`、`instrument`（stackprof / ruby-prof / memory_profiler 包装）。

- `runtime/ruby.ts` provider 注册 `cpu` / `threads` / `memory`。
- `checkup`：`threads` ← rbspy dump，`cpu` ← rbspy record；内存无包装命令时记录降级。
- CLI：`ruby-cpu`、`ruby-dump`、`ruby-memory`、`ruby-instrument`。

### 5.5 降级与测试

- rbspy 不可用：提示 `gem install rbspy`，或改用 `stackprof` / `ruby-prof` 包装。
- ptrace 受限：提示 `ptrace_scope` 与 `CAP_SYS_PTRACE`，容器需 `SYS_PTRACE`。
- 单元测试：rbspy dump / stackprof fixture；callgrind 复用回归。
- 集成测试：`tests/e2e/fixtures/ruby/` 循环脚本；无 Ruby 或 rbspy 时 skip。

## 6. PHP

### 6.1 能力矩阵

| 能力 | 工具 | 通道 | 说明 |
|---|---|---|---|
| CPU 采样 | `phpspy -p <pid>` | B | ptrace，输出折叠栈 |
| 栈快照 | `phpspy` 采样快照 | B | 卡死排查 |
| CPU / 内存 | `php-spx` 扩展 | C + D | 输出数据文件，需解析 |
| 调用分析 | XHProf / Tideways | C + D | 扩展式采集，JSON |
| CPU（最低成本） | Xdebug profiler | C + D | **输出 cachegrind 格式**，直接复用解析器 |
| Pool 指标 | PHP-FPM status | A | 进程池基线，非采样 |

### 6.2 目标解析

- 新增 `runtime: "php"`。
- `detectRuntime()` 增加 `php` / `php-fpm` / `composer` / `artisan`。
- FPM 场景：`--pid` 可能指向 master，需展开为 worker：
  1. 读取 `/proc/<pid>/task/*/children`；
  2. 无权限时用 `pgrep -P <pid>`；
  3. 多个 worker 时要求显式选择，或对第一个 worker 采样并记录选择依据。
- CLI 可选 `--fpm-pool <name>`，通过 `php-fpm` status 页辅助定位。

### 6.3 工具封装与解析

新增 `src/perf/tools/php.ts`：

```typescript
export async function expandFpmWorkers(pid: number): Promise<number[]>;
export async function runPhpSpy(pid: number, options: { durationMs?: number; rate?: number }): Promise<{ foldedStacks: string[] }>;
export async function runPhpSpySnapshot(pid: number): Promise<{ foldedStacks: string[] }>;
export async function runXdebug(command: string[], options: { outputDir?: string }): Promise<{ file: string }>;
export async function runPhpSpx(command: string[], options: { outputDir?: string }): Promise<{ file: string }>;
export async function runXhprof(command: string[], options?: { outputFile?: string }): Promise<{ file: string }>;
```

解析器：

| 文件 | 输入 | 输出 |
|---|---|---|
| 新增 `parsers/phpspy.ts` | folded stacks | `CpuProfile` |
| 复用 `parsers/cachegrind.ts` | `cachegrind.out.*` | `CallProfile` → `CpuProfile` |
| 新增 `parsers/spx.ts` | SPX 数据文件 | `MemoryProfile` / `CpuProfile` |
| 新增 `parsers/xhprof.ts` | XHProf / Tideways JSON | `CallProfile` |

### 6.4 高层 API、组合与 CLI

新增 `src/perf/api/php.ts`：`PhpProfiler` 提供 `detect`、`cpu`（phpspy 优先，Xdebug 降级）、`dump`、`memory`（SPX）、`instrument`（Xdebug / SPX / XHProf 包装）。

- `runtime/php.ts` provider 注册 `cpu` / `memory` / `threads`。
- `checkup`：`cpu` ← phpspy 或 Xdebug；`memory` ← SPX；线程段使用 phpspy 快照。
- CLI：`php-cpu`、`php-dump`、`php-memory`、`php-xdebug`。

### 6.5 降级与测试

- phpspy 不可用：提示安装或改用 Xdebug（标记 high overhead）。
- Xdebug 未开启：提示 `xdebug.mode=profile`、`xdebug.output_dir`，并警告生产禁用。
- FPM 多 worker：要求 `--pid` 精确指定，或记录所选 worker。
- 单元测试：cachegrind fixture（复用）、phpspy / SPX / XHProf fixture。
- 集成测试：PHP CLI + Xdebug 生成 cachegrind（确定性最高）；phpspy 在无权限环境 skip。

## 7. 统一数据映射

| 语言 | CPU | 内存 / 堆 | GC | 线程 |
|---|---|---|---|---|
| Rust | pprof-rs → `CpuProfile`；cargo flamegraph 折叠栈 | pprof heap / DHAT → `MemoryProfile` | 不适用 | gdb / perf 栈 → `ThreadDump` |
| .NET | speedscope → `CpuProfile` | SOS histo / gcdump → `HistogramResult` | counters → `GcAnalysisResult` | SOS clrthreads → `ThreadDump` |
| Ruby | rbspy / stackprof → `CpuProfile` | memory_profiler / Vernier → `MemoryProfile` | 不适用 | rbspy dump → `ThreadDump` |
| PHP | phpspy / cachegrind → `CpuProfile` | SPX → `MemoryProfile` | 不适用 | phpspy 快照 → `ThreadDump` |

规则：GC 不适用的语言在 `gcAnalysis` 中返回带说明的 `GC_NOT_APPLICABLE` Finding，不返回全零成功。

## 8. 分阶段实施

### P1.0 基础设施

| 任务 | 产物 |
|---|---|
| Runtime 枚举与识别扩展 | `types.ts` / `target.ts` |
| Runtime provider 注册表 | `src/perf/runtime/provider.ts` / `index.ts` |
| 通用 speedscope 解析器 | `parsers/speedscope.ts` |
| 共享 ptrace 能力探测 | `tools/ptrace.ts` |
| 端点 kind 与配置字段 | `target.ts` / `types/config.ts` |
| CLI `--runtime` 选项 | `cli/perf.ts` |
| 组合 API 接入 provider 回退 | `compose/*.ts` |

验收：既有测试全部通过；未注册 runtime 时行为与现状一致。

### P1.1 Rust

验收：对开启 pprof-rs 的 Rust 进程完成 `rust-cpu` / `rust-heap`；`criterion` 输出可解析；无端点时给出明确指引。

### P1.2 .NET

验收：对 dotnet console 进程完成 `dotnet-cpu`（speedscope）、`dotnet-heap`（gcdump / SOS）、`dotnet-gc`（counters）；dotnet-monitor 端点可完成一次 `checkup`。

### P1.3 Ruby

验收：`ruby-dump` 产出线程快照；`ruby-cpu` 产出折叠栈；无 ptrace 权限时返回降级建议；`ruby-prof` callgrind 可解析。

### P1.4 PHP

验收：Xdebug cachegrind 完成 `php-cpu`；phpspy 可用时产出采样折叠栈；FPM master 可展开 worker；Xdebug 未开启时给出修复指引。

## 9. 测试策略

### 9.1 单元测试

| 模块 | 方式 |
|---|---|
| `parsers/criterion.ts` / `dhat.ts` | JSON fixture |
| `parsers/speedscope.ts` | 多语言 speedscope fixture（.NET / Ruby / Dart 共用） |
| `parsers/sos-histo.ts` / `sos-threads.ts` / `dotnet-counters.ts` | 真实命令输出 fixture |
| `parsers/rbspy.ts` / `stackprof.ts` | 文本 fixture |
| `parsers/phpspy.ts` / `spx.ts` / `xhprof.ts` | 文本 / JSON fixture |
| `runtime/provider.ts` | 注册、重复注册、回退分派 |
| `target.ts` | 新 runtime 识别、`dotnet-monitor://` 解析、显式 `--runtime` 优先 |
| `tools/ptrace.ts` | `ptrace_scope` 读取与权限判定（mock fs） |

### 9.2 集成测试

```text
tests/e2e/scenarios/perf/
├── rust-pprof.test.ts        # pprof-rs endpoint -> cpu / heap
├── rust-bench.test.ts        # criterion estimates.json
├── dotnet-trace.test.ts      # dotnet-trace speedscope -> cpu
├── dotnet-gc.test.ts         # dotnet-counters -> GcAnalysisResult
├── dotnet-heap.test.ts       # gcdump / SOS histo
├── ruby-rbspy.test.ts        # dump / record（无权限 skip）
├── ruby-prof.test.ts         # callgrind printer
├── php-xdebug.test.ts        # cachegrind 复用
└── php-phpspy.test.ts        # attach 采样（无权限 skip）
```

### 9.3 端到端与降级

- `dap perf checkup --runtime rust --endpoint ...`、`--runtime dotnet --endpoint dotnet-monitor://...`、`--runtime ruby --pid ...`、`--runtime php --pid ...` 各执行一次。
- 断言 report 的 `sections` 按语言正确填充，且 `degradations` 明确列出跳过项。
- 断言不支持能力返回显式错误或 `GC_NOT_APPLICABLE`，不返回全零成功。

## 10. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| Rust 二进制无法从进程名识别 | 目标 runtime 错误 | 显式 `--runtime rust` / pprof 探活 / 协议线索 |
| pprof-rs 未开启 | Rust 采样不可用 | `detect()` 探活 + 注册指引 |
| .NET 诊断 socket 权限 | dotnet-trace 失败 | 改用 dotnet-monitor HTTP；提示容器共享 `/tmp` |
| dotnet-dump / gcdump 停顿 | 生产抖动 | high overhead + 双重门禁 |
| Ruby / PHP ptrace 受限 | attach 不可用 | 共享 ptrace 探测 + 包装通道降级 |
| Xdebug 开销高 | 生产不可用 | 标记 high，默认关闭，`--yes` 才允许 |
| speedscope / pprof 产物过大 | 内存与 IO 压力 | `maxOutputBytes` 上限 + top-N 截断 + 流式写入 |
| 多语言 provider 分派遗漏 | 行为不一致 | provider 注册表 + 组合层回退测试 |
| 版本差异（.NET 3.0-、Ruby 2.x、PHP 7.0-） | 命令不支持 | 版本探测 + 明确最低版本建议 |

## 11. 验收标准

1. `npm run typecheck`、`npm run lint`、`npm test` 全部通过。
2. 四类语言均可解析出正确的 `PerfTarget.runtime`，显式 `--runtime` 优先于自动识别。
3. Rust 可通过 pprof-rs 完成 CPU / heap；.NET 可通过 trace / counters / gcdump 完成 CPU / GC / heap；Ruby 可通过 rbspy 完成 CPU / 线程；PHP 可通过 Xdebug / phpspy 完成 CPU。
4. `dap perf checkup` 对四类语言均能产出报告，缺失能力以 `degradations` 或显式错误披露。
5. daemon 与 SSH 模式下，attach 类工具在目标主机执行，产物可回传。
6. 新增能力均有单元测试与可跳过的集成测试，不引入对 CI 环境的强依赖。

## 12. 变更文件清单

| 类型 | 文件 |
|---|---|
| 类型 | `src/perf/types.ts`、`src/types/config.ts` |
| 目标解析 | `src/perf/target.ts`、`src/perf/capability.ts` |
| 运行时 Provider | `src/perf/runtime/provider.ts`、`src/perf/runtime/index.ts`、`src/perf/runtime/{rust,dotnet,ruby,php}.ts` |
| 工具 | `src/perf/tools/{rust,dotnet,ruby,php,ptrace}.ts` |
| 解析器 | `src/perf/parsers/{speedscope,criterion,dhat,dotnet-counters,sos-histo,sos-threads,rbspy,stackprof,phpspy,spx,xhprof}.ts` |
| 高层 API | `src/perf/api/{rust,dotnet,ruby,php}.ts` |
| 组合 | `src/perf/compose/{checkup,cpu-profile,memory-profile,gc-analysis}.ts` |
| CLI | `src/cli/perf.ts`、`src/cli/formatter.ts`（如需新表格） |
| 协议 | `src/protocol/dap/client.ts`（`runtimeName` 映射） |
| 配置/安全 | `src/perf/presets.ts`、`src/perf/security.ts`、`src/sdk/config/loader.ts`（env 白名单） |
| 注册 | `src/perf/index.ts`、`package.json`（无新增依赖时不变） |
| 测试 | `src/perf/__tests__/*`、`tests/e2e/scenarios/perf/*` |

## 13. 实施顺序建议

1. P1.0 基础设施（provider 注册表 + speedscope + ptrace 探测），先保证既有行为不变。
2. P1.1 Rust（复用 pprof 全链路，验证 provider 模型）。
3. P1.2 .NET（端点 + 转储，验证多能力 provider）。
4. P1.3 Ruby（复制 Python attach 模式，成本最低）。
5. P1.4 PHP（Xdebug cachegrind 先行，phpspy 次之）。
6. 每完成一门语言，同步更新 `docs/analysis/2026-11-30-perf-language-coverage-analysis.md` 的覆盖矩阵与 `docs/命令速查.md`。
