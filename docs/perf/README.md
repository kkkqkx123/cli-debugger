# perf / jmap 性能分析能力设计方案

> 项目: [cli-debugger](https://github.com/kkkqkx123/cli-debugger)
> 目标: 为多语言调试 CLI 补充 `perf`、`jmap` 等性能测试命令的支持，统一性能分析能力与调试能力
> 状态: 设计方案（待评审）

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
| 扩展方式 | 复用项目的可选能力模式（同 `ExtendedDebugProtocol`），新增 `PerfCapable` 可选接口 + `supportsPerf()` 能力检测 |
| 目标解析 | 复用现有 `ProcessDiscoverer`（`findProcessByPort` / `findProcessByName`）定位 PID，支持 `--pid` / `--attach host:port` / 进程名 / `--endpoint`（Go pprof / CDP 直接走 HTTP）四种方式 |
| 工具执行 | 新增 `ExternalCommandRunner`，安全执行 `perf` / `jmap` / `jstack` / `jstat` / `jcmd` / `jps` / `go tool pprof` / `py-spy` / `node` / `valgrind` / `heaptrack` / `strace` / `bpftrace`，带超时、参数校验、退出码语义化 |
| 工具发现 | JDK 工具链基于进程的 `java.home` 自动定位（jmap/jstack/jstat/jcmd/jps 与目标 JVM 版本一致）；Go 走 pprof HTTP 端点（无需本机权限，支持远程）；Node 走 CDP/启动参数；py-spy/perf/valgrind 走系统 PATH + 能力检查 |
| 高层 API | `PerfProber` / `CpuProfiler` / `HeapAnalyzer` / `ThreadDumper` / `GcMonitor`（JVM）+ `GoProfiler` / `PythonProfiler` / `NodeProfiler` / `MemoryAnalyzer` / `SyscallTracer`（按 runtime 分发） |
| 组合 API | `performanceCheckup`（性能体检）、`cpuProfile`（CPU 画像）、`heapDiffAnalysis`（堆差异/泄漏）、`memoryProfile`（跨语言内存画像）、`gcAnalysis`（GC 分析）、`hangAnalysis`（卡顿/死锁） |
| SDK 集成 | `Debugger.perf` 访问器（同 `query` / `assert` / `format` 模式）+ 独立 `createPerfAnalyzer()` 入口 |
| CLI 集成 | `dap perf` 子命令组（probe / cpu / memory / gc / checkup / diff / hang + 各语言专属命令），支持 `--json` / 输出文件 |
| 输出集成 | 复用 text / json / table 输出体系，新增 report 模式（Markdown / JSON 报告文件） |

## 3. 支持的工具与语言矩阵

项目已支持 5 种调试协议（JDWP / Dlv / DebugPy / JsDebug / LLDB），性能分析按相同语言维度补齐工具链：

### 3.1 按运行时分组

| 运行时（调试协议） | 性能工具 | 优先级 |
|-------------------|---------|:------:|
| JVM（JDWP） | `jps`、`jmap`（-heap/-histo/-dump）、`jstack`、`jstat`、`jcmd`、JFR、`async-profiler` | P0/P1 |
| Go（Dlv） | `go tool pprof`（HTTP 端点，**支持远程**）、`go test -bench`、`runtime/metrics` | P1 |
| Python（DebugPy） | `py-spy`（dump/top/record）、`cProfile`/`pstats`、`tracemalloc`、`memray`、`pympler`、`pyperf` | P1 |
| JS/TS（JsDebug/CDP） | `node --cpu-prof`、`--heap-prof`、`--trace-gc`、`--prof-process`、**CDP Profiler/HeapProfiler**、`clinic.js`、`0x` | P1 |
| 原生 C/C++/Rust（LLDB） | `perf`、`valgrind`（memcheck/callgrind/massif）、`gperftools`、`gprof`、`heaptrack`、`strace`/`ltrace`、`bpftrace`；Rust: `cargo flamegraph`、`pprof-rs`、`criterion`、`tokio-console` | P1/P2 |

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

## 4. 文档导航

| 文档 | 内容 |
|------|------|
| `docs/perf/design.md` | 总体架构设计：能力域划分、目录结构、接口定义、工具矩阵、错误处理 |
| `docs/perf/api-design.md` | 高层 API 与组合 API 详细设计：签名、参数、返回类型、典型用法 |
| `docs/perf/integration.md` | 集成方案：与协议层 / SDK / CLI / 会话 / 监控 / 配置 / 平台 / 输出的集成点 |
| `docs/perf/roadmap.md` | 分阶段实施路线图、测试策略、验收标准 |
