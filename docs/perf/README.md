# perf / jmap 性能分析能力设计方案

> 项目: [cli-debugger](https://atomgit.com/2301_79774860/cli-debugger)
> 目标: 为多语言调试 CLI 补充 `perf`、`jmap` 等性能测试命令的支持，统一性能分析能力与调试能力
> 状态: 设计方案 v2（已并入差距分析与补充计划，待评审）

## 1. 背景与动机

cli-debugger 目前是一个覆盖 JDWP / Dlv / LLDB / DebugPy / JsDebug 五种调试协议的多语言调试 CLI，已具备：

- 协议层插件化架构（`DebugProtocol` 基础接口 + `ExtendedDebugProtocol` 可选能力模式）
- SDK 高层编程接口（`Debugger` 类 + query / assert / format / config 模块）
- CLI 命令体系（debug / step / break / eval / inspect / threads 等）
- 会话管理、进程发现（`ProcessDiscoverer`）、监控轮询、多格式输出等基础设施

但调试只能解决"程序哪里错了"，性能问题（CPU 占用、内存泄漏、GC 停顿、线程卡死）需要 `perf`、`jmap`、`jstack`、`jstat` 等性能/诊断工具的配合。当前项目对这些能力完全空白。

本设计的目标是：**在不侵入调试协议的前提下，为 cli-debugger 增加一个与调试能力并行的"性能分析能力域"，封装统一的工具执行、输出解析、高层 API 与组合 API，并与现有 SDK / CLI / 会话 / 监控 / 配置体系无缝集成。**

## 2. 设计结论摘要

| 维度 | 结论 |
|------|------|
| 能力定位 | 新增独立的 `perf` 能力域（`src/perf/`），与调试协议平行，不修改 `DebugProtocol` 核心接口 |
| 扩展方式 | 新增 `PerfCapable`（`resolvePerfTargetHint`）可选接口 + `supportsPerf()` 能力检测；协议只提供线索，不承担 PID 探测 |
| 目标解析 | `TargetResolver` 复用 `ProcessDiscoverer` + `/proc` 探针（cmdline / status / stat）解析 PID / runtime / `jdkHome`，并做 PID 复用校验；支持 `--pid` / `--port` / `--name` / `--endpoint` / `--jmx` / `--remote` |
| 工具执行 | `ExternalCommandRunner` 接口 + `LocalCommandRunner` / `DaemonCommandRunner`；`spawn` 不经 shell，带超时、输出上限、产物登记；脚本类命令走 `rawArgs` |
| 工具发现 | JDK 工具链基于进程的 `java.home` 自动定位（jmap/jstack/jstat/jcmd/jps 与目标 JVM 版本一致）；Go 走 pprof HTTP 端点（无需本机权限，支持远程）；Node 走 CDP/启动参数；py-spy/perf/valgrind 走系统 PATH + 能力检查 |
| 高层 API | `PerfProber` / `CpuProfiler` / `HeapAnalyzer` / `ThreadDumper` / `GcMonitor` + `JvmProfiler` / `GoProfiler` / `GoTraceProfiler` / `PythonProfiler` / `NodeProfiler` / `NodeDiagnostics` / `MemoryAnalyzer` / `NativeProfiler` / `SyscallTracer` / `SystemProbe` |
| 组合 API | `performanceCheckup` / `cpuProfile` / `cpuDiff` / `heapDiffAnalysis` / `memoryProfile` / `gcAnalysis` / `jfrAnalysis` / `traceAnalysis` / `lockAnalysis` / `ioProfile` / `hangAnalysis` / `baselineCompare` |
| SDK 集成 | `Debugger.perf` 访问器（同 `query` / `assert` / `format` 模式）+ 独立 `createPerfAnalyzer()` 入口 + `PerfPresets` |
| CLI 集成 | `dap perf` 完整命令组（probe / cpu / cpu-stat / off-cpu / trace / memory / gc / checkup / diff / cpu-diff / hang / lock / io / system / baseline + 各语言专属），支持 `--json` / `--output-file` / `--yes` |
| 输出集成 | CLI 侧复用 `cli/formatter`，SDK 字符串格式化复用 `sdk/format`，perf 报告由 `perf/output` 独立渲染；report 独立渲染，支持 Markdown / JSON、脱敏与 `degradations` |
| daemon / 远程 | 新增 daemon `perf.*` IPC 命令，工具在目标所在主机执行；远程 JVM 通过 JMX / JFR streaming 补充，不再只依赖本机 Attach |
| 错误模型 | `PerfError` 采用字符串错误码，需扩展 `APIError` 支持 string code 或独立实现，避免与现有 number code 冲突 |
| 配置加载 | `DEBUGGER_PERF_*` 需扩展 `sdk/config/loader.ts` 的环境变量白名单；`plugins.perf` 需独立 Zod 校验（当前 `plugins` 为 `record<string, unknown>`） |
| 生产安全 | 每个工具标注开销等级（低 / 中 / 高 / STW），高风险操作需显式 `--yes` 与 `allowDestructive` 双重门禁 |
| 设计可行性 | 协议客户端当前不暴露目标 PID（Dlv / DebugPy / LLDB / JsDebug），需先补齐 PID / 端点获取能力再实现 `PerfCapable` |

## 3. 支持的工具与语言矩阵

项目已支持 5 种调试协议（JDWP / Dlv / DebugPy / JsDebug / LLDB），性能分析按相同语言维度补齐工具链：

### 3.1 按运行时分组

| 运行时（调试协议） | 性能工具 | 优先级 |
|-------------------|---------|:------:|
| JVM（JDWP） | `jps`、`jmap`（-heap/-histo/-dump）、`jstack`、`jstat`、`jcmd`；JFR、`async-profiler` 见 3.4 | P0 主路径 |
| Go（Dlv） | `go tool pprof`（HTTP 端点，**支持远程**）、`go test -bench`、`runtime/metrics` | P1 |
| Python（DebugPy） | `py-spy`（dump/top/record）、`cProfile`/`pstats`、`tracemalloc`、`memray`、`pympler`、`pyperf` | P1 |
| JS/TS（JsDebug/CDP） | `node --cpu-prof`、`--heap-prof`、`--trace-gc`、`--prof-process`、**CDP Profiler/HeapProfiler**、`clinic.js`、`0x` | P1 |
| 原生 C/C++（LLDB） | `perf`、`valgrind`（memcheck/callgrind/massif）、`gperftools`、`gprof`、`heaptrack`、`strace`/`ltrace`、`bpftrace` | P1/P2 |
| Rust | `pprof-rs`（HTTP CPU/heap）、`cargo flamegraph`、`criterion`、DHAT、`perf`/gdb 栈 | P1 |
| .NET | `dotnet-trace`（speedscope）、`dotnet-counters`、`dotnet-dump` + SOS、`dotnet-gcdump`、`dotnet-monitor`（HTTP） | P1 |
| Ruby | `rbspy`（dump/record）、`stackprof`、`ruby-prof`（callgrind）、`memory_profiler` | P1 |
| PHP | `phpspy`、Xdebug（cachegrind）、`php-spx`、XHProf/Tideways、PHP-FPM status | P1 |

### 3.2 关键工具速览

| 工具 | 平台 | 能力 | 采集方式 |
|------|------|------|---------|
| `perf` (record/stat/report) | Linux | CPU 采样、PMU 计数、火焰图 | attach + 内核采样 |
| `jmap -heap/-histo/-dump` | 跨平台（JDK 自带） | 堆摘要 / 对象直方图 / .hprof 转储 | JDK Attach |
| `jstack` | 跨平台（JDK 自带） | 线程转储、死锁检测 | JDK Attach |
| `jstat -gc` | 跨平台（JDK 自带） | GC / 堆空间实时采样 | JDK Attach |
| `go tool pprof` | 跨平台 | CPU / heap / goroutine / block / mutex | HTTP（无需本机权限） |
| `py-spy` | Linux / macOS / Windows | CPU 采样、栈转储、火焰图 | attach + 采样（无侵入） |
| `node --cpu-prof` / `--trace-gc` | 跨平台 | CPU profile / GC 事件日志 | 进程启动参数 |
| CDP Profiler / HeapProfiler | 跨平台 | 运行时 CPU / 堆采样 | 经 js-debug 客户端 |
| `valgrind`（memcheck/callgrind/massif） | Linux / macOS | 内存错误 / 调用分析 / 堆曲线 | 进程包装 |
| `heaptrack` | Linux | 堆分配追踪 | 进程包装 |
| `strace -c` / `bpftrace` | Linux | 系统调用统计 / 动态追踪 | attach / eBPF |
| `ps` / `/proc` | 跨平台 | 进程状态、内存占用基线 | 系统查询 |
| macOS `sample` / `spindump` | macOS | CPU 采样替代方案 | 系统采样 |
| `wpr` / `wmic` / PowerShell | Windows | CPU 记录 / 进程内存替代方案 | 系统采集 |

### 3.3 可视化生态

所有采样工具统一产出折叠栈（`CpuProfile.foldedStacks`），供 `inferno` / `flamegraph.pl` / `speedscope` / `pprof -http` 渲染火焰图。

详见 [design.md 第 4 节 工具支持矩阵](design.md#4-工具支持矩阵)。

### 3.4 补充工具（P1/P2，现有设计的缺口）

P0 主路径（JDK 四件套、Go pprof、py-spy、Node CPU/堆/GC、perf/valgrind/strace）保持不变；以下工具用于补齐“off-CPU、执行轨迹、锁竞争、符号化、远程/持续 profiling”等盲区，按需接入，不作为首个里程碑的阻塞项。

| 运行时 | 补充工具 | 新增能力 | 优先级 |
|--------|---------|---------|:------:|
| JVM | `jfr`（`jcmd JFR.start/dump` + `jfr print --json`）、`async-profiler`（cpu/wall/alloc/lock）、`jinfo`、`jhsdb`、`jattach`、`jcmd VM.native_memory` | 飞行记录、off-CPU/锁/分配采样、参数与本地内存诊断、容器 Attach | P1 |
| Go | `runtime/trace` + `go tool trace`、`gops`、`fgprof`、`go test -cpuprofile/-memprofile/-blockprofile/-mutexprofile` | 执行轨迹、off-CPU、基准 profile | P1 |
| Python | `pyinstrument`、`scalene`、`line_profiler`、`viztracer`、`objgraph` | 低开销采样、行级热点、时间线、引用链泄漏定位 | P1/P2 |
| Node | `--report-on-fatalerror` 诊断报告、`trace_events`、`perf_hooks`（事件循环延迟）、`--heapsnapshot-signal`、`memlab`、`--prof`/`--prof-process` | 诊断报告、事件循环延迟、堆快照信号、泄漏复现 | P1/P2 |
| 原生 | `perf` off-cpu/c2c/lock/sched/trace、`cachegrind`、`helgrind`/`drd`、`bcc`/eBPF、`gdb`/`eu-stack`/`pstack`/`gcore`、`addr2line`/`debuginfod` | off-CPU、缓存/锁竞争、eBPF 追踪、栈抓取、符号化 | P1/P2 |
| 系统 | `pidstat`/`sar`/`iostat`/`vmstat`、`/proc/<pid>/io`、`smaps_rollup`、cgroup v2、`docker stats`/`crictl stats` | 资源基线、IO、PSS、容器指标 | P2 |
| 远程/持续 | JMX / `jstatd` / JFR streaming、Pyroscope / Grafana Alloy | 远程 JVM 与持续 profiling | P2 |

## 4. 文档导航

| 文档 | 内容 |
|------|------|
| `docs/perf/design.md` | 总体架构设计：能力域划分、目录结构、接口定义、全部工具矩阵、目标解析契约、错误处理、生产安全等级 |
| `docs/perf/api-design.md` | 高层 API 与组合 API 详细设计：签名、参数、返回类型、典型用法、规则引擎与报告脱敏 |
| `docs/perf/integration.md` | 集成方案：与协议层 / SDK / CLI / daemon / 会话 / 监控 / 配置 / 平台 / 输出 / 安全的集成点 |
| `docs/perf/roadmap.md` | 分阶段实施路线图（含 Phase 0.5 可行性修正、Phase 2.5 增强工具、Phase 3.5 远程与持续）、测试策略、验收标准 |

## 5. 覆盖评估摘要（v2）

| 维度 | 覆盖度 | 主要缺口 |
|------|:------:|---------|
| 工具主路径 | 高 | JFR、async-profiler、Go trace、Node 诊断报告、原生 off-CPU / 符号化未落到 API 与 CLI |
| 架构与接口 | 中高 | `PerfCapable` 设计过于乐观；runner 未复用现有进程组管理 |
| 协议联动 | 低 | 实际客户端不暴露目标 PID（Dlv / DebugPy / LLDB / JsDebug） |
| SDK / CLI | 中 | 示例 API 与现有 `Debugger.info` 不匹配；命令组与 daemon 模式冲突 |
| daemon / 远程 | 缺失 | 无 daemon `perf.*` 命令；远程 JVM 无 JMX / JFR streaming 方案 |
| 配置 / 错误 / 输出 | 中低 | `plugins` 为 unknown、env 白名单未扩展、`APIError.code` 类型冲突、两套输出体系未统一 |
| 安全 / 降级 / 测试 | 中低 | 生产开销等级、敏感数据脱敏、PID 复用、平台矩阵未覆盖 |

## 6. 补充优先级

1. **P0（Phase 0.5，可行性修正）**：`PerfTargetHint` 契约与各协议 PID 获取、`/proc` 探针与 PID 复用校验、runner 复用与信号清理、`PerfError` 类型方案、配置 schema / env 扩展、daemon 策略定案、修正文档中的示例与错误引用。
2. **P1（Phase 2.5，工具深度）**：JFR / async-profiler、Go trace / fgprof、Python 低开销与行级工具、Node 诊断报告与事件循环指标、原生 off-CPU / cachegrind / helgrind / eBPF / 符号化、系统资源与容器指标。
3. **P2（Phase 3.5，远程与持续）**：JVM JMX / jstatd / JFR streaming、Pyroscope / Grafana Alloy、可视化一键生成与打开、商业工具（MAT / JMC）集成。
