# 性能分析域总览

性能域提供跨语言的 CPU、内存、GC 与追踪分析，覆盖 JVM、Go、Python、Node、dotnet、Ruby、PHP 与原生运行时。命令行、编程门面与底层分析器三层入口层层递进，实现细节见 `../architecture/perf-domain.md`。

## 使用入口

命令行经 `dap perf` 按目标解析与能力分发调用，目标支持进程号、端口、进程名、端点串、JMX 地址与会话等形式。应用集成优先用性能客户端门面，底层分析器适合直接调用原子能力，调试会话中可从当前会话推断目标。

## 原生与 Python 工具

本轮将此前已实现但未暴露的工具接入能力目录与分发。能力元数据新增
`platforms`、`requires`、`maturity`、`fallback` 等可选字段，
`dap perf list` 与 `doctor` 可据此提示平台和前置条件。

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `native.memcheck` | valgrind memcheck | `NativeMemoryCheckResult` |
| `native.callgrind` | valgrind callgrind + callgrind_annotate | `CallProfile` |
| `native.massif` | valgrind massif | `MemoryProfile` |
| `native.drd` | valgrind drd | `LockAnalysisResult` |
| `native.gperftools` | gperftools `pprof` + 已有 `.heap` | `MemoryProfile` |
| `python.viztracer` | viztracer | `PerfArtifact` |

## P1 高频工具第一批

P1 按 `plan/active/2026-12-12-p1-high-frequency-tools-phased-design.md` 分阶段落地。
第一批以复用既有解析器与结果类型为主，配方表 `src/perf/recipes.ts` 与
`dispatch`、catalog、工具定义由一致性单测共同守护。

| 能力 | 工具 | 结果 |
| --- | --- | --- |
| `benchmark.compare` | 读取两份 BenchmarkResult / JMH JSON | `BenchmarkResult` |
| `profile.diff` | 读取两份 CpuProfile JSON 或 folded stacks | `CpuDiffResult` |
| `symbolize` | addr2line / llvm-symbolizer / debuginfod | `SymbolizedProfile` |
| `go.benchstat` | `go test -bench -benchmem` | `BenchmarkResult` |
| `node.prof` | `node --prof` + `node --prof-process` | `CpuProfile` |
| `ruby.callgrind` | ruby-prof callgrind printer | `CallProfile` |

## 安全与运维

高风险采集需同时满足配置开关与命令行确认。JMX 口令只接受环境变量与命令行，不进入配置文件、日志与报告。部署、环境变量、退出码与远端可达性约定见 `../guides/deployment.md`。
