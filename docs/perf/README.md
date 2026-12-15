# 性能分析域总览

性能域提供跨语言的 CPU、内存、GC 与追踪分析，覆盖 JVM、Go、Python、Node、dotnet、Ruby、PHP 与原生运行时。命令行、编程门面与底层分析器三层入口层层递进，实现细节见 `../architecture/perf-domain.md`。

## 使用入口

命令行经 `dap perf` 按目标解析与能力分发调用，目标支持进程号、端口、进程名、端点串、JMX 地址与会话等形式。应用集成优先用性能客户端门面，底层分析器适合直接调用原子能力，调试会话中可从当前会话推断目标。

## 原生与 Python 工具

本轮将此前已实现但未暴露的工具接入能力目录与分发。能力元数据新增
`platforms`、`requires`、`fallback` 等可选字段，
`dap perf list` 与 `doctor` 可据此提示平台和前置条件。

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `native.memcheck` | valgrind memcheck | `NativeMemoryCheckResult` |
| `native.callgrind` | valgrind callgrind + callgrind_annotate | `CallProfile` |
| `native.massif` | valgrind massif | `MemoryProfile` |
| `native.drd` | valgrind drd | `LockAnalysisResult` |
| `native.gperftools` | gperftools `pprof` + 已有 `.heap` | `MemoryProfile` |
| `python.viztracer` | viztracer | `PerfArtifact` |

## 高频工具：解析与对比

这些能力以复用既有解析器与结果类型为主，配方表 `src/perf/recipes.ts` 与
`dispatch`、catalog、工具定义由一致性单测共同守护。

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `benchmark.compare` | 读取两份 BenchmarkResult / JMH JSON | `BenchmarkResult` |
| `profile.diff` | 读取两份 CpuProfile JSON 或 folded stacks | `CpuDiffResult` |
| `symbolize` | addr2line / llvm-symbolizer / debuginfod | `SymbolizedProfile` |
| `go.benchstat` | `go test -bench -benchmem` | `BenchmarkResult` |
| `node.prof` | `node --prof` + `node --prof-process` | `CpuProfile` |
| `ruby.callgrind` | ruby-prof callgrind printer | `CallProfile` |

## 平台工具与语言高频能力

覆盖语言高频、.NET/Native 平台工具与 bcc/bpftrace 一级化，
全部沿用配方表 + 解析器夹具 + dispatch 负向路径的一致性守护。

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `python.memray` | memray run + flamegraph --json | `MemoryProfile` |
| `python.tracemalloc` | `python -X tracemalloc` + atexit 快照 | `MemoryTrace` |
| `php.trace` | Xdebug trace 模式（`.xt`） | `CallProfile` |
| `jvm.jmh` | 用户 JMH 命令（JSON/CSV 自动探测） | `BenchmarkResult` |
| `jvm.jfr.events` | `jfr print --json` 事件级聚合 | `JfrEventsResult` |
| `go.pprof.diff` | pprof -top / folded / CpuProfile JSON 归一化 | `CpuDiffResult` |
| `node.heap.diff` | V8 `.heapsnapshot` 聚合对比 | `HeapDiffResult` |
| `dotnet.bench` | BenchmarkDotNet JSON / 命令 | `BenchmarkResult` |
| `dotnet.gcdump.diff` | 两份 `.gcdump` 聚合对比 | `HeapDiffResult` |
| `dotnet.sos` | dotnet-dump analyze（任意 SOS 命令） | `CommandResult` |
| `dotnet.trace.providers` | dotnet-trace list-profiles | `string[]` |
| `native.gprof` | gprof flat profile / gmon.out + 二进制 | `CallProfile` |
| `native.perf.mem` | perf mem record/report | `CpuProfile` |
| `native.perf.sched` | perf sched record/report | `SchedulerAnalysis` |
| `native.eu-stack` / `native.pstack` | elfutils eu-stack / pstack(gstack) | `ThreadDump` |
| `native.bpftrace` | bpftrace 脚本一级化（需 consent） | `CommandResult` |
| `native.bcc` | BCC 工具目录探测 + 透传（需 consent） | `CommandResult` |

## 原生 perf 能力接入

将底层已实现但未暴露的原生工具接入能力目录、配方表与分发器：

| 能力 | 工具 | 结果 | 前置 |
| --- | --- | --- | --- |
| `native.heaptrack` | heaptrack + heaptrack_print（包裹程序启动） | `MemoryProfile` | heaptrack |
| `native.dhat` | `valgrind --tool=dhat`（包裹程序启动） | `MemoryProfile` | valgrind |
| `native.perf.top` | `perf top --stdio` 短窗口采样 | `CpuProfile` | perf / perf_event |
| `syscall.library` | `ltrace -c` 库调用汇总 | `SyscallSummary` | ltrace |

缺件时统一返回 `perf.tool_not_found`，并按各能力的 `fallback` 提示降级路径。

## perf annotate / script / trace

补齐 `perf annotate` / `perf script` / `perf trace` 三个高频能力，
并登记新的结果类型（`AnnotateResult`、`ScriptExport`、`TraceTimeline`）。
这三个能力都需要 `perf` 工具链；`native.annotate` 还需要目标的调试符号。

| 能力 | 工具 | 结果 | 前置 |
| --- | --- | --- | --- |
| `native.annotate` | `perf annotate --stdio -l`（可用 `--symbol` 限定函数） | `AnnotateResult` | perf / 调试符号 |
| `native.perf.script` | `perf script -i perf.data`（`--script-format folded\|raw`） | `ScriptExport` | perf |
| `native.perf.trace` | `perf trace -p <pid>`（逐调用 syscall 时间线） | `TraceTimeline` | perf / perf_event / tracefs |

用法示例：

```bash
dap perf run native.annotate --file perf.data --symbol main
dap perf run native.perf.script --file perf.data --script-format folded
dap perf run native.perf.trace --pid 3421 --duration 5s
```

说明：

- `native.annotate` 与 `native.perf.script` 以既有 `perf.data` 为输入，不需要解析目标；
  先用 `perf record -g` 采集。`native.perf.script` 的 `folded` 输出可直接交给
  `flame.render` 渲染火焰图。
- `native.annotate` 按指令与源码行给出占比，用于定位“某函数内哪条指令/哪行最热”；
  缺少调试符号时只能得到地址级结果。
- `native.perf.trace` 依赖 tracefs（`/sys/kernel/tracing`），受限容器内会返回
  结构化 `PerfError` 而不是崩溃。
- 缺件或权限不足统一走 `perf.tool_not_found` / `perf.permission_denied`，并按
  `fallback` 提示降级路径（`cpu.profile` / `syscall.summary`）。

## in-process GC 采集器

两条 in-process 能力以注入方式采集 GC 统计，输出统一收敛到 `GcAnalysisResult`：

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `python.gc` | stdlib `gc` 注入脚本（`gc.get_stats()` + 活对象普查） | `GcAnalysisResult` |
| `go.gctrace` | `GODEBUG=gctrace=1` 包装任意 Go 二进制 | `GcAnalysisResult` |

说明：`python.gc` 由包装脚本单次遍历 `gc.get_objects()` 产出对象总数与
类型直方图（一次性开销，随堆规模增长）；Python 周期 GC 无可观测暂停
时间，暂停指标恒为 0。`go.gctrace` 的 STW 暂停取 sweep-termination 与
mark-termination 两段之和（concurrent mark 阶段不计入），CPU 占比取
最后一行的累计值。缺件回退均为 `gc.sample`。

## 安全与运维

高风险采集需同时满足配置开关与命令行确认。JMX 口令只接受环境变量与命令行，不进入配置文件、日志与报告。部署、环境变量、退出码与远端可达性约定见 `../guides/deployment.md`。
