# 性能分析能力域架构设计

## 1. 设计原则

### 1.1 与调试协议解耦

`perf` / `jmap` 等工具**不是调试协议**。它们通过操作系统（信号、procfs、perf_event 子系统）或 JDK Attach API 与目标进程交互，走的是独立通道：

```text
调试能力: cli-debugger --> 调试协议 (JDWP/DAP/Delve/...) --> 目标进程
性能能力: cli-debugger --> 外部工具 (perf/jmap/jstack/...) --> 目标进程 (PID)
```

因此不修改 `DebugProtocol` 核心接口，而是新增一个平行的能力域，二者共享目标解析、输出、会话等基础设施。

### 1.2 复用现有模式

| 项目既有模式 | 本设计复用方式 |
|-------------|---------------|
| `registerProtocol` 协议注册表 | `registerPerfTool` 工具注册表 |
| `ExtendedDebugProtocol` 可选能力 + `supportsFeature` | `PerfCapable` 可选接口 + `supportsPerf()` |
| `Debugger.query / assert / format` 模块访问器 | `Debugger.perf` 模块访问器 |
| `Poller` 轮询监控 | GC / CPU 连续采样复用 Poller 语义 |
| `ProcessDiscoverer` 进程发现 | 目标解析（PID 定位）直接复用 |
| LLDB Python bridge 的 `spawn` 子进程管理 | `ExternalCommandRunner` 借鉴其生命周期/超时管理 |
| `daemon/launch.ts` 的进程组、`targetPid` 上报与信号清理 | 长采样命令（perf record / jstat）复用其进程组终止与 PID 校验经验 |
| output text/json/table 格式化 | 新增 report 模式复用 |
| `src/sdk/format/` 与 `src/cli/formatter.ts` 两套输出 | CLI 侧复用后者，SDK / 报告侧复用前者；report 渲染器独立，避免第三套实现 |

### 1.3 能力分级（feature-gating）

性能工具依赖操作系统与运行时，必须做能力探测与优雅降级：

- **不可用**：工具不存在、无权限、平台不支持 -> 返回明确的 `PerfError`（带错误码与修复建议），不抛出原始堆栈
- **部分可用**：如 `jmap -histo` 可用但 `-heap` 被拒绝 -> 单命令失败不影响整体报告

## 2. 总体架构

```mermaid
graph TD
    A["SDK: Debugger.perf / createPerfAnalyzer"] --> B["PerfAnalyzer 门面"]
    B --> C["高层 API: CpuProfiler / HeapAnalyzer / ThreadDumper / GcMonitor / PerfProber"]
    C --> D["组合 API: performanceCheckup / cpuProfile / heapDiffAnalysis / hangAnalysis"]
    C --> E["ExternalCommandRunner 命令执行器"]
    D --> E
    E --> F["工具注册表 registerPerfTool"]
    F --> G["perf / jmap / jstack / jstat / jcmd / jps"]
    E --> H["TargetResolver 目标解析"]
    H --> I["ProcessDiscoverer 平台层"]
    E --> J["Parsers 输出解析器"]
    C --> J
    J --> K["统一数据模型 perf/types"]
    B --> L["报告: performanceReport / 输出模块"]
```

### 2.1 执行位置与 daemon 代理

当 CLI 处于 `--daemon` 或远程会话时，目标进程位于 daemon / 远端主机，外部工具必须在目标主机执行。`ExternalCommandRunner` 因此抽象为接口，提供两种实现：

- `LocalCommandRunner`：直接 `spawn` 本机工具（默认）；
- `DaemonCommandRunner`：把 `{ tool, args, timeout, options }` 经 IPC 发给 daemon，由 daemon 在目标主机执行并回传 `CommandResult` 与产物路径。

`PerfAnalyzer` 在创建时注入 runner，高层 / 组合 API 不感知执行位置。daemon 侧新增 `perf.run` / `perf.resolveTarget` 命令（逻辑名，实现映射为 `perfRun` / `perfResolveTarget`），纳入 `DaemonCommands` 与 `INVOKE_WHITELIST`（详见 `integration.md` 第 5 节）。

## 3. 目录结构

新增 `src/perf/` 目录，与 `src/protocol/`、`src/sdk/` 平级：

```text
src/perf/
├── index.ts                 # 模块导出 + 默认工具自动注册
├── types.ts                 # 统一数据模型（PerfTarget / PerfTargetHint、HeapSummary、ThreadDump、GcStats、CpuProfile、MemoryProfile、JfrSummary、TraceSummary、LockProfile、IoProfile、SystemSnapshot 等）
├── errors.ts                # PerfError + PerfErrorCode（独立域，string code + suggestions）
├── interface.ts             # PerfTool 接口（工具插件契约）
├── registry.ts              # registerPerfTool / getPerfTool / hasPerfTool
├── runner.ts                # ExternalCommandRunner 接口 + LocalCommandRunner（spawn/超时/输出捕获/退出码语义化）
├── capability.ts            # 能力探测：findTool、checkPermission、supportsPerf 聚合
├── target.ts                # TargetResolver：PID / host:port / 进程名 -> 分析目标
├── parsers/
│   ├── jps.ts               # jps -l 输出解析
│   ├── jmap-heap.ts         # jmap -heap 输出解析
│   ├── jmap-histo.ts        # jmap -histo 输出解析
│   ├── jstack.ts            # jstack 输出解析（含死锁段）
│   ├── jstat.ts             # jstat -gc 输出解析
│   ├── perf-stat.ts         # perf stat 输出解析
│   ├── perf-report.ts       # perf report --stdio / folded 输出解析
│   ├── pprof.ts             # go tool pprof top/text 输出解析
│   ├── pystack.ts           # py-spy dump / top 输出解析
│   ├── pstats.ts            # cProfile pstats 输出解析
│   ├── node-cpuprofile.ts   # V8 .cpuprofile JSON 解析（-> 折叠栈）
│   ├── node-gc.ts           # node --trace-gc 日志解析
│   ├── jfr.ts               # jfr print --json 事件解析（GC / 编译 / 线程 / 异常）
│   ├── go-trace.ts          # go tool trace 摘要与时间线解析
│   ├── node-report.ts       # Node diagnostic report / trace_events 解析
│   ├── callgrind.ts         # valgrind callgrind 输出解析
│   ├── cachegrind.ts        # valgrind cachegrind 缓存命中解析
│   ├── helgrind.ts          # valgrind helgrind / drd 锁竞争与竞态解析
│   ├── massif.ts            # valgrind massif 输出解析
│   ├── heaptrack.ts         # heaptrack 摘要输出解析
│   ├── perf-offcpu.ts       # perf off-cpu / c2c / lock 输出解析
│   ├── system.ts            # pidstat / /proc/<pid>/io / smaps_rollup 解析
│   └── strace-summary.ts    # strace -c 汇总输出解析
├── tools/
│   ├── jdk.ts               # JDK 工具链：基于目标 java.home 解析工具路径、自动版本匹配
│   ├── jfr.ts               # JFR：jcmd JFR.start/dump + jfr print --json（远程/容器友好）
│   ├── async-profiler.ts    # async-profiler：cpu/wall/alloc/lock 采样与火焰图产物
│   ├── perf.ts              # perf 工具封装（stat/record/report/top/off-cpu/c2c/lock）
│   ├── go-pprof.ts          # Go pprof：HTTP 端点抓取 + 纯 JS 解析（go tool pprof 为可选增强）
│   ├── go-trace.ts          # Go runtime/trace：/debug/pprof/trace + go tool trace
│   ├── python.ts            # py-spy / cProfile / tracemalloc / pyinstrument / scalene 封装
│   ├── node.ts              # node --cpu-prof / --heap-prof / --trace-gc / --prof-process 封装
│   ├── node-report.ts       # Node 诊断报告、trace_events、perf_hooks 指标采集
│   ├── valgrind.ts          # valgrind（memcheck/callgrind/cachegrind/massif/helgrind/drd）封装
│   ├── syscall.ts           # strace / ltrace / bpftrace / bcc 封装
│   ├── system.ts            # pidstat / sar / iostat / /proc/<pid>/io / smaps_rollup / cgroup
│   └── proc.ts              # ps / /proc 轻量探测与 PID 复用校验
├── analysis/              # 通用分析器
│   ├── prober.ts            # PerfProber：进程发现（JVM / Go / Python / Node / 原生）
│   ├── cpu.ts               # CpuProfiler：perf 采样画像（原生/跨语言）
│   ├── heap.ts              # HeapAnalyzer：jmap 堆分析（JVM）
│   ├── threads.ts           # ThreadDumper：jstack 线程转储（JVM）
│   ├── gc.ts                # GcMonitor：jstat 连续采样（JVM）
│   ├── memory.ts            # MemoryAnalyzer：valgrind massif / heaptrack / gperftools
│   ├── native/              # NativeProfiler：cachegrind / helgrind / drd / off-cpu / 符号质量
│   ├── system.ts            # SystemProbe：pidstat / IO / smaps_rollup / cgroup / 容器
│   └── syscall.ts           # SyscallTracer：strace 汇总 / bpftrace 动态追踪
├── profilers/             # 按语言划分的 profiler
│   ├── jvm.ts               # JvmProfiler：JFR + async-profiler
│   ├── go.ts                # GoProfiler：pprof CPU/heap/goroutine/block/mutex
│   ├── go-trace.ts          # GoTraceProfiler：runtime/trace
│   ├── python.ts            # PythonProfiler：py-spy / cProfile / tracemalloc / pyinstrument / scalene
│   ├── node.ts              # NodeProfiler：--cpu-prof / --heap-prof / CDP
│   ├── node-report.ts       # NodeDiagnostics：诊断报告 / trace_events / perf_hooks
│   ├── rust.ts              # RustProfiler
│   ├── dotnet.ts            # DotnetProfiler
│   ├── ruby.ts              # RubyProfiler
│   └── php.ts               # PhpProfiler
├── compose/
│   ├── checkup.ts           # performanceCheckup 组合 API（按 runtime 分发工具链）
│   ├── cpu-profile.ts       # cpuProfile 组合 API（按 runtime 选择采样器）
│   ├── cpu-diff.ts          # cpuDiff：两次 CPU profile 对比（回归定位）
│   ├── heap-diff.ts         # heapDiffAnalysis 组合 API（JVM / Python / Go / 原生统一内存基线）
│   ├── memory-profile.ts    # memoryProfile 组合 API（跨语言内存画像）
│   ├── gc-analysis.ts       # gcAnalysis 组合 API（jstat / node --trace-gc / Go GC / JFR）
│   ├── jfr-analysis.ts      # jfrAnalysis：JFR 事件聚合（GC / 编译 / 锁 / 异常）
│   ├── trace-analysis.ts    # traceAnalysis：Go runtime/trace 调度与阻塞时间线
│   ├── lock.ts              # lockAnalysis：死锁 / 锁竞争 / 线程阻塞（跨语言）
│   ├── io.ts                # ioProfile：/proc/<pid>/io、strace、eBPF IO 聚合
│   ├── baseline.ts          # baselineCompare：基线采集与多指标对比
│   ├── hang.ts              # hangAnalysis 组合 API（含 off-CPU 判定）
│   └── index.ts             # 组合 API 注册与导出
├── daemon-runner.ts         # DaemonCommandRunner：经 IPC 在目标主机执行
├── security.ts              # 生产开销等级、敏感数据脱敏、命令审计
├── remote.ts                # 远程目标解析（JMX / JFR streaming / SSH / daemon）
├── report.ts                # performanceReport：报告聚合、脱敏与输出
└── __tests__/               # 单元测试（parser fixture、runner mock、registry）
```

## 4. 工具支持矩阵

工具按目标运行时分组。每个运行时对应项目已支持的一种调试协议，形成「调试协议 + 性能工具」的完整能力对：

| 运行时 | 调试协议 | 性能工具链 |
|--------|---------|-----------|
| JVM（Java/Kotlin/Scala） | JDWP | jps / jmap / jstack / jstat / jcmd / async-profiler / JFR |
| Go | Dlv | go tool pprof（HTTP 端点）/ go test -bench / runtime/metrics |
| Python | DebugPy | py-spy / cProfile / tracemalloc / memray / pympler / pyperf |
| JavaScript/TypeScript | JsDebug（CDP） | node --cpu-prof / --heap-prof / --trace-gc / CDP Profiler / clinic.js / 0x |
| 原生（C/C++/Rust） | LLDB | perf / valgrind / gperftools / gprof / heaptrack / strace / bpftrace |

### 4.1 JDK 工具链（P0 主路径 + P1 增强，跨平台）

| 工具 | 子命令 | 用途 | 目标语言 | 权限要求 |
|------|--------|------|---------|---------|
| `jps` | `-l -q -v` | JVM 进程发现 | Java/Kotlin/Scala | 同用户 |
| `jmap` | `-heap` | 堆配置/使用摘要 | 同上 | 同用户（Attach） |
| `jmap` | `-histo[:live]` | 对象直方图 | 同上 | 同用户（Attach） |
| `jmap` | `-dump:format=b,file=` | 堆转储 .hprof | 同上 | 同用户（Attach），转储目录可写 |
| `jstack` | `-l` | 线程转储 + 锁信息 | 同上 | 同用户（Attach） |
| `jstat` | `-gc -t` | GC/堆空间采样 | 同上 | 同用户（Attach） |
| `jcmd` | `Thread.print`、`GC.heap_info` | 统一命令入口 | 同上 | 同用户（Attach） |
| `jfr` | `JFR.start / JFR.dump`（经 jcmd） | 飞行记录（JVM 性能事件） | 同上 | 同用户（Attach） |
| `async-profiler` | `-d <sec> -e cpu -o flamegraph` | 采样火焰图（含 native/JIT 栈） | 同上 | 同用户 + `perf_event_paranoid` |

**JDK 版本匹配**：jmap/jstack/jstat/jcmd 必须与目标 JVM 的 JDK 版本匹配（Attach API 对主版本敏感）。通过以下顺序解析：

1. 会话/配置显式指定的 `jdkHome`
2. 目标进程的 `java.home`（Linux 读取 `/proc/<pid>/cmdline` 推导，或经 JDWP `classpaths` 推断）
3. `JAVA_HOME` 环境变量
4. 系统 PATH（降级，带版本警告）

**JFR 与 async-profiler 的定位（P1 补充）**：

- **JFR** 是 JDK 自带的低开销飞行记录，`jcmd JFR.start` / `JFR.dump` 落盘 `.jfr`，再用 `jfr print --json` 解析（GC、编译、线程、异常、锁事件）。远程 / 容器场景可配合 JFR streaming（启动参数或 JMX）读取，避免本机 Attach 限制，是现有“远程 JVM 不可分析”结论的主要补充路径。
- **async-profiler** 覆盖 CPU（`-e cpu`）、墙钟（`-e wall`，用于 off-CPU / 锁等待）、分配（`-e alloc`）、锁（`-e lock`），输出 collapsed 折叠栈或 JFR。它依赖 `perf_event_paranoid`（wall 模式可降级为 itimer），属于用户自备工具，由 `toolPaths` 指定，不自动下载。
- `jinfo`（查看 / 动态修改 manageable 参数）、`jhsdb`（core dump 事后分析）、`jattach`（容器内 Attach）、`jcmd VM.native_memory`（NMT）作为诊断补充，优先级 P1/P2。

### 4.2 Go（P1，go tool pprof，支持远程）

Go 运行时的性能分析走标准库 `net/http/pprof` HTTP 端点，**通过 HTTP 抓取 profile 文件，不依赖本机 Attach 权限，天然支持远程目标**（区别于 JVM Attach 工具）：

| 工具 | 端点 / 命令 | 用途 | 采集方式 |
|------|------------|------|---------|
| `go tool pprof` | `/debug/pprof/profile?seconds=N` | CPU profile | HTTP GET + pprof 解析 |
| `go tool pprof` | `/debug/pprof/heap` | 堆分配（inuse/alloc） | HTTP GET |
| `go tool pprof` | `/debug/pprof/goroutine?debug=2` | goroutine 栈转储（类似 jstack） | HTTP GET |
| `go tool pprof` | `/debug/pprof/block` / `/mutex` | 阻塞 / 锁竞争分析 | HTTP GET |
| `go test -bench` | `go test -bench=. -benchmem` | 基准测试 | 进程内执行 |
| `runtime/metrics` | `/debug/metrics`（或进程内） | 运行时指标（GC/调度/内存） | HTTP GET |

解析与可视化：`go tool pprof -top -nodecount=N <profile>` 输出 top 热点；`go tool pprof -raw` + inferno 生成折叠栈火焰图；`pprof -http` 交互式查看。

能力探测：目标进程是否开启 `net/http/pprof`（HTTP 探活）；未开启时提示在程序 import `_ "net/http/pprof"` 或使用 `-cpuprofile` 标志。

**补充能力（P1）**：

| 工具 | 端点 / 命令 | 用途 |
|------|------------|------|
| `runtime/trace` | `/debug/pprof/trace?seconds=N`、`go test -trace` | 执行轨迹（调度、GC、syscall、block） |
| `go tool trace` | `go tool trace <trace>` | 轨迹时间线与可视化 |
| `gops` | `gops <pid>` | 进程列表、GC、stack、stats |
| `fgprof` | 引入 `fgprof` 后的 `/debug/pprof/fgprof` | off-CPU + on-CPU 混合采样 |
| `go test` profile 标志 | `-cpuprofile/-memprofile/-blockprofile/-mutexprofile` | 基准 / 测试阶段的 profile |

**pprof 解析策略**：优先使用纯 JS 解析 pprof protobuf（目标主机可能没有 Go 工具链，且远程场景不应依赖本机 `go tool pprof`）；`go tool pprof` 作为可选增强，仅在需要 `-http` / 图形化时调用。

### 4.3 Python（P1，py-spy / cProfile / tracemalloc + 增强工具）

| 工具 | 命令 | 用途 | 采集方式 |
|------|------|------|---------|
| `py-spy` | `py-spy record/dump/top -p <pid>` | 采样 CPU profile / 栈转储（无侵入，生产安全） | attach + 采样（类似 jstack + perf 合体） |
| `cProfile` | `python -m cProfile` / 代码内 | 函数级 CPU profile | 进程内 |
| `pstats` | `python -m pstats` | cProfile 结果分析 | 文本解析 |
| `tracemalloc` | 代码内 `tracemalloc` | 内存分配追踪与快照 diff | 进程内 |
| `memray` | `memray run` / `memray flamegraph` | 采样内存 profile（native 栈、火焰图、live 报告） | attach/run |
| `pympler` | 代码内 `pympler` | 对象级内存统计（类 jmap -histo） | 进程内 |
| `pyperf` | `python -m pyperf` | 基准测试框架 | 进程内 |

`py-spy` 是最高价值项：对运行中的 Python 进程无需侵入即可做 CPU 采样（`record` 产出火焰图）与栈转储（`dump`，排查卡死），权限要求低于 JVM Attach。

**补充能力（P1/P2）**：

| 工具 | 命令 | 用途 |
|------|------|------|
| `pyinstrument` | `pyinstrument -p <pid>` / `python -m pyinstrument` | 低开销采样 profiler，适合生产 |
| `scalene` | `scalene --html` | CPU + 内存 + GPU 组合画像 |
| `line_profiler` | `kernprof -l -v` | 行级热点定位 |
| `viztracer` | `viztracer` | 时间线 / 并发 / 异步可视化 |
| `objgraph` | 代码内 `objgraph` | 引用链与泄漏对象定位（补充 pympler） |

`py-spy` 能力探测除 `toolExists` 外，还需读取 `/proc/sys/kernel/yama/ptrace_scope` 并检查 `CAP_SYS_PTRACE`；容器场景需确认 PID namespace 与 `SYS_PTRACE` capability。

### 4.4 JavaScript / TypeScript（P1，Node/V8，CDP 原生集成 + 诊断报告）

Node.js 内置工具优先，且 **CDP Profiler/HeapProfiler 域与现有 js-debug 客户端（CDP 协议）天然集成**：

| 工具 | 命令 / 端点 | 用途 | 采集方式 |
|------|------------|------|---------|
| V8 CPU profiler | `node --cpu-prof --cpu-prof-dir` | 启动期 CPU profile（.cpuprofile JSON） | 进程启动参数 |
| V8 heap profiler | `node --heap-prof` | 堆分配 profile（.heapprofile JSON） | 进程启动参数 |
| GC 日志 | `node --trace-gc` | GC 事件日志（暂停/频率） | 进程启动参数 |
| V8 tick | `node --prof` + `node --prof-process` | 采样日志 -> 文本/csv/火焰图 | 进程启动参数 + 后处理 |
| CDP Profiler | `Profiler.start/stop`（--inspect） | 运行时 CPU profile | 经 js-debug 客户端连接 |
| CDP HeapProfiler | `HeapProfiler.takeHeapSnapshot` | 堆快照 | 经 js-debug 客户端连接 |
| `clinic.js` | `clinic doctor / flame / heapprofiler` | 事件循环延迟 / CPU 火焰图 / 堆 | 进程包装 |
| `0x` | `0x <script>` | 一键火焰图 | 进程包装 |

`.cpuprofile` 为 JSON 格式（调用树），解析后可直接转折叠栈，供 speedscope / flamegraph 渲染。CDP 路径下 `NodeProfiler` 与 `PerfCapable` 协同：js-debug 会话既做调试又能直接启动采样。

**补充能力（P1/P2）**：

| 工具 / 参数 | 用途 |
|------------|------|
| `--report-on-fatalerror` / `--report-*` | 崩溃、内存、句柄、GC 诊断报告 |
| `trace_events` / `--trace-event-categories` | 运行时事件时间线 |
| `perf_hooks`（`monitorEventLoopDelay`） | 事件循环延迟指标（支撑 `EVENT_LOOP_BLOCKED` 规则） |
| `--heapsnapshot-signal=SIGUSR2` | 运行中触发堆快照，无需重启 |
| `memlab` | 内存泄漏复现与聚类 |
| `--prof` + `--prof-process` | V8 tick 采样后处理 |

**CDP 集成现状**：现有 `CdpDebugClient` 只启用 `Runtime` / `Log` / `Debugger` 域，未实现 `Profiler` / `HeapProfiler`。`NodeProfiler` 应复用已导出的 `CdpTransport` 新增域封装（`Profiler.enable/start/stop`、`HeapProfiler.takeHeapSnapshot`），不另起 WebSocket 连接。

### 4.5 原生（C/C++/Rust）（P1，valgrind / gperftools / heaptrack / cachegrind / helgrind）

| 工具 | 命令 | 用途 | 目标语言 | 采集方式 |
|------|------|------|---------|---------|
| `valgrind` | `valgrind --tool=memcheck` | 内存错误检测 | C/C++/Rust | 进程包装 |
| `valgrind` | `valgrind --tool=callgrind` | 函数级调用分析（含缓存） | 同上 | 进程包装 |
| `valgrind` | `valgrind --tool=massif` | 堆内存随时间曲线 | 同上 | 进程包装 |
| `gperftools` | `pprof` + `libprofiler.so` / `tcmalloc` | CPU / 堆 profiler | 同上 | 进程包装 + 采样 |
| `gprof` | `-pg` 编译 + `gprof` | 函数级 profile（需重编译） | 同上 | 重编译 |
| `heaptrack` | `heaptrack <app>` / `heaptrack_print` | 堆分配追踪（轻量替代 massif） | 同上 | 进程包装 |
| `strace` | `strace -c -p <pid>` | 系统调用统计 | 跨语言 | attach |
| `ltrace` | `ltrace -c -p <pid>` | 库调用统计 | 跨语言 | attach |
| `bpftrace` | `bpftrace -e <script>` | 动态追踪（kprobe/uprobe/tracepoint） | 跨语言 | 内核 eBPF |

Rust 专属补充：`cargo flamegraph`（perf + inferno 一键火焰图）、`pprof-rs`（采样 profiler，输出 pprof 格式，可被 `go tool pprof` 消费）、`criterion`（基准测试）、`tokio-console`（异步运行时诊断，Tokio 应用）。这些工具统一归类为"原生运行时"能力，`PerfTarget.runtime = "native"`。

**补充能力（P1/P2）**：

| 工具 | 用途 | 备注 |
|------|------|------|
| `valgrind --tool=cachegrind` | 缓存命中 / 分支预测分析 | 与 callgrind 互补 |
| `valgrind --tool=helgrind` / `drd` | 竞态、锁顺序、死锁检测 | 并发问题必补 |
| `perf` off-cpu / `c2c` / `lock` / `sched` / `trace` | off-CPU、伪共享、锁竞争、调度、syscall | 现有设计只有 stat/record/report/top |
| `bcc` / eBPF（`offcputime`、`profile`、`biolatency`） | 内核级阻塞与 IO 延迟 | bpftrace 之外更成熟的工具集 |
| `gdb` / `eu-stack` / `pstack` / `gcore` | 卡死现场栈抓取、core dump | 无调试会话时的兜底 |
| `addr2line` / `debuginfod` / `nm` / `objdump` | 符号化与去混淆 | 决定 perf/valgrind 结果可用性 |

### 4.6 perf（P1，仅 Linux，跨语言通用）

| 子命令 | 用途 | 权限要求 |
|--------|------|---------|
| `perf stat -p <pid>` | 事件级计数（cycles/instructions/cache） | `CAP_PERFMON` 或 `perf_event_paranoid <= 1` |
| `perf record -p <pid> -g` | 调用栈采样 | 同上 |
| `perf report --stdio` / `--stdio --folded` | 采样报告 / 火焰图折叠数据 | 只读 |
| `perf top -p <pid>` | 实时采样（结合监控模式） | 同上 |
| `perf record -e off-cpu` / `-e sched` | off-CPU / 调度延迟（定位等待型卡顿） | 同上 |
| `perf c2c` / `perf lock` / `perf mem` | 伪共享、锁竞争、内存访问分析 | 同上 |
| `perf trace -p <pid>` | syscall 追踪（strace 的轻量替代） | 同上 |

perf 对原生目标（C/C++/Rust/Go 带符号）直接可用；对 JVM 目标配合 `-XX:+PreserveFramePointer` 与 perf 事件可采集 JIT 栈（不保证完整，建议优先 async-profiler）。

能力探测流程：`toolExists("perf")` -> 读取 `/proc/sys/kernel/perf_event_paranoid` -> 执行 `perf stat -p <self-pid> sleep 0.1` 试运行 -> 给出降级建议（`sudo sysctl kernel.perf_event_paranoid=-1` 或容器内不可用）。

### 4.7 火焰图 / 可视化生态（跨语言）

所有采样类工具统一产出**折叠栈（folded stack）**，作为可视化通用中间格式：

| 工具 | 用途 |
|------|------|
| `inferno` / `flamegraph.pl` | 折叠栈 -> SVG 火焰图 |
| `speedscope` | 查看 .cpuprofile / .speedscope.json（JS/通用） |
| `pprof -http` | 交互式火焰图 / 调用图 |
| `go tool pprof -raw` | pprof 文件 -> 折叠栈 |

报告层约定：`CpuProfile.foldedStacks` 是通用字段，无论采集工具是 perf、py-spy、node --cpu-prof 还是 go tool pprof，组合 API 输出一致的折叠栈格式。

### 4.8 平台替代方案（P2）

| 平台 | CPU 采样 | 进程/内存 |
|------|---------|----------|
| macOS | `sample <pid> <sec>`、`spindump` | `ps`、`vmmap` |
| Windows | `wpr`（Windows Performance Recorder） | `wmic process` / PowerShell `Get-Process` |

### 4.9 系统级资源工具（P2，checkup 与 ioProfile 使用）

| 工具 | 用途 |
|------|------|
| `pidstat` / `vmstat` / `iostat` / `sar` / `mpstat` | CPU / 内存 / IO / 上下文切换基线 |
| `/proc/<pid>/io`、`/proc/<pid>/smaps_rollup` | 进程 IO 字节、PSS / RSS / Swap |
| cgroup v2（`cpu.stat`、`memory.current`、`memory.events`） | 容器资源与 OOM 事件 |
| `docker stats` / `crictl stats` | 容器级 CPU / 内存 / IO |
| `ss` / `nethogs` / `tcpdump` | 网络连接与流量 |

定位：由 `SystemProbe` 统一封装，供 `checkup.process`、`ioProfile`、`baselineCompare` 使用；不做全量系统监控平台。

### 4.10 不支持与降级场景

- 远程调试目标（JDWP 跨主机）：`jmap` / `jstack` / `jstat` 等 Attach 工具只能操作本机进程；**Go pprof（HTTP）、CDP Profiler、JVM JMX / JFR streaming 例外，天然支持远程**。远程场景按以下顺序降级：
  1. 目标开启 JMX / JFR streaming（JDK 14+）时，经 `remote.ts` 读取 JFR 事件、线程与 GC 数据；
  2. 存在 daemon / SSH 通道时，经 `DaemonCommandRunner` 在目标主机执行工具；
  3. 否则提示用户在目标主机运行 cli-debugger，并明确列出缺失能力。
- 容器内运行：perf 通常不可用（无 CAP_PERFMON），JVM Attach 可能因 PID namespace 隔离失效；HTTP 类（Go pprof / CDP）与 JFR streaming 不受影响；容器场景优先 `jattach` + cgroup 指标。
- 生产环境：`jmap -dump`、`-histo:live`、`jstack` 可能触发 STW 或安全点停顿，必须显式 `allowDestructive` 且提示开销（见 4.12）。

### 4.11 远程与持续 profiling（P2）

| 能力 | 工具 / 协议 | 说明 |
|------|------------|------|
| 远程 JVM 事件 | JMX / `jstatd` / JFR streaming | 不依赖本机 Attach，支持容器与跨主机 |
| 持续 profiling | Pyroscope / Grafana Alloy / Parca | 把采样结果持续上报，支持跨时间对比 |
| 远程执行 | daemon `perf.run` / SSH | 工具在目标主机执行，结果结构化回传 |
| 产物拉取 | SCP / daemon artifact | `.hprof`、`.jfr`、`.pprof`、`perf.data` 回传与清理 |

### 4.12 工具开销与生产安全等级

| 等级 | 典型工具 | 约束 |
|:----:|---------|------|
| 低 | `jps`、`jstat`、`ps`、`/proc`、`gops`、pprof HTTP 读取 | 默认可执行 |
| 中 | `py-spy record`、`async-profiler`、`perf record`、`node --cpu-prof`、`go tool pprof` | 需提示采样开销；生产环境限制时长与频率 |
| 高 | `jstack -l`、`jmap -histo:live`（触发 Full GC）、`jcmd GC.heap_dump` | 需 `allowDestructive` 与 `--yes`，并提示停顿 |
| STW / 重 | `jmap -dump`、`gcore`、`valgrind massif`（包装启动） | 双重门禁 + 预估耗时/磁盘空间；禁止自动执行 |

统一由 `security.ts` 维护等级表与门禁判断，CLI / SDK / daemon 共用，避免各处散落 `allowDestructive` 判断。

## 5. 核心接口定义

### 5.1 PerfTool（工具插件契约）

```typescript
// src/perf/interface.ts
export interface PerfTool {
  /** 工具标识，如 "jmap"、"jstack"、"jstat"、"perf" */
  name: string;
  /** 支持的平台：linux / darwin / win32 */
  platforms: string[];
  /** 生产开销等级，用于门禁与提示 */
  overhead: "low" | "medium" | "high" | "stw";
  /** 探测工具是否可用（路径解析 + 权限检查），返回带建议的检查结果 */
  check(options: ToolCheckOptions): Promise<ToolAvailability>;
  /** 执行单次命令并返回结构化结果 */
  run<T>(request: ToolRequest): Promise<T>;
}

export interface ToolCheckOptions {
  target?: PerfTarget;
  jdkHome?: string;
}

export interface ToolAvailability {
  available: boolean;
  /** 解析到的可执行文件绝对路径 */
  path?: string;
  /** 不可用原因与修复建议 */
  reason?: string;
  suggestions: string[];
}

export interface ToolRequest {
  target: PerfTarget;
  args: string[];
  /** 命令超时（毫秒） */
  timeout?: number;
  /** 是否允许执行需要权限的命令（--dump 落盘、--live 等） */
  allowDestructive?: boolean;
}
```

### 5.2 PerfTarget 与 PerfTargetHint（分析目标）

```typescript
// src/perf/types.ts
export interface PerfTargetHint {
  /** 端口反查：JDWP / JsDebug 的监听端口 */
  port?: number;
  /** 启动 / attach 时已知的目标 PID（daemon launch targetPid、dlv ProcessPid 等） */
  launchPid?: number;
  /** Node inspector / CDP 端口 */
  cdpPort?: number;
  /** Go pprof 端点 */
  pprofEndpoint?: string;
  /** JMX / JFR streaming 端点 */
  jmxEndpoint?: string;
  /** 远程主机（daemon / SSH / 直接 host:port） */
  host?: string;
  source?: "pid" | "port" | "name" | "endpoint";
}

export interface PerfTarget {
  pid: number;
  name?: string;
  /** 目标类型：jvm / go / python / js / native / unknown */
  runtime: "jvm" | "go" | "python" | "js" | "native" | "unknown";
  /** 进程启动时间（Linux /proc/<pid>/stat 第 22 字段），用于 PID 复用校验 */
  startTime?: number;
  /** 进程 uid，用于 Attach 权限检查 */
  uid?: number;
  /** 容器 / namespace 标识（可选） */
  containerId?: string;
  /** JVM 专属：解析到的 java.home（用于匹配 JDK 工具） */
  jdkHome?: string;
  /** Go 专属：pprof HTTP 端点（默认 http://127.0.0.1:6060/debug/pprof/，支持远程） */
  pprofEndpoint?: string;
  /** JS 专属：CDP 调试端点（ws://host:port），用于 Profiler/HeapProfiler 域 */
  cdpEndpoint?: string;
  /** JVM 专属：JMX / JFR streaming 端点（远程场景） */
  jmxEndpoint?: string;
  /** Python 专属：进程入口与解释器路径（py-spy 需要解释器信息） */
  pythonPath?: string;
  /** 来源：--pid / --attach host:port / 进程名 / endpoint */
  source: "pid" | "port" | "name" | "endpoint";
  /** 与调试会话的关联（若由 Debugger 发起） */
  sessionId?: string;
  /** 目标是否位于远端（daemon / SSH） */
  remote?: boolean;
}
```

**目标解析流程**（`TargetResolver`）：

1. 协议客户端提供 `resolvePerfTargetHint()`（可选），只返回它确实知道的线索，不承诺持有 PID；
2. `TargetResolver` 合并 hint 与 CLI / 配置（`--pid` / `--port` / `--name` / `--endpoint`）；
3. 通过 `ProcessDiscoverer` + `/proc` 探针补全 `runtime`、`uid`、`startTime`、命令行；
4. **PID 复用校验**：同一 PID 的 `startTime` 发生变化时报 `InvalidTarget`，避免误分析新进程；
5. 生成 `PerfTarget`；远程目标标记 `remote = true`，由 daemon / SSH 通道执行工具。

### 5.3 PerfCapable（协议层可选能力，修正版）

遵循 `ExtendedDebugProtocol` 的可选方法 + 能力检测模式，但协议侧只提供**目标线索**，不承担 PID 探测与运行时识别：

```typescript
// src/perf/capability.ts
export interface PerfCapable {
  /** 返回目标线索；不承诺一定持有 PID，返回 null 表示无法提供 */
  resolvePerfTargetHint?(): Promise<PerfTargetHint | null>;
  /** 是否具备性能分析能力（实现 resolvePerfTargetHint 即为 true） */
  supportsPerf?(): boolean;
}

export function supportsPerf(client: unknown): client is PerfCapable {
  return (
    typeof client === "object" &&
    client !== null &&
    typeof (client as PerfCapable).resolvePerfTargetHint === "function"
  );
}
```

未补齐前，对应客户端的 `supportsPerf()` 应返回 `false`，避免返回 `null` 被误判为“可分析但无目标”。

各协议实际可获取的信息（与当前代码一致，实现前必须先补“需要新增”列）：

| 协议 | runtime | 现有可获取信息 | 需要新增 |
|------|:-------:|---------------|---------|
| JDWP | jvm | `host` / `port`（端口即目标 JVM） | 无（`findProcessByPort` + `/proc/<pid>/cmdline` 推导 `java.home`） |
| Dlv | go | `host` / `port`（端口是 dlv server，**不是**目标 Go 进程） | dlv RPC `ProcessPid`，或 daemon launch 的 `targetPid`；pprof 端点探测 |
| DebugPy | python | `host` / `port`（端口是 debugpy adapter） | 解析 DAP `process` 事件或 launch 配置中的 `processId` |
| LLDB | native | bridge 脚本已有 `process.GetProcessID()`（`connection.py`） | 客户端暴露 `pid()` 方法 |
| JsDebug | js | `config.port` 即 inspector 端口；`CdpTransport` 已导出 | 暴露 `cdpPort`；复用 `CdpTransport` 增加 `Profiler` / `HeapProfiler` 域 |

**注意**：v1 文档中“会话已持有本地进程 PID，直接返回”的假设与实际代码不符（`DlvClient` 只保存 host/port，`DebugPyClient` 基于 DAP adapter，`LLDBClient` 未暴露 PID）。实现顺序必须是“先补 PID / 端点获取能力，再实现 `PerfCapable`”。

目标运行时识别（`TargetResolver`）：扩展 `ProcessInfo`（当前仅 `pid` / `name` / `command`），新增 Linux `/proc/<pid>/cmdline`、`/proc/<pid>/status`（uid）、`/proc/<pid>/stat`（starttime）探针；macOS 用 `ps -o pid,comm,args`；Windows 用 PowerShell `Get-CimInstance Win32_Process`。识别顺序：`java` / `kotlin` / `scala` -> jvm、Go 二进制特征 -> go、`python` -> python、`node` -> js、其余 -> native。

### 5.4 ExternalCommandRunner（命令执行器）

借鉴 LLDB bridge 的子进程生命周期管理，但面向一次性/短时工具命令：

```typescript
// src/perf/runner.ts
export interface CommandRunOptions {
  /** 白名单式参数校验（防误用），默认开启 */
  validateArgs?: boolean;
  /** 脚本类命令（bpftrace -e）跳过白名单，但仍经 spawn 不经 shell */
  rawArgs?: boolean;
  timeout: number;          // 默认 30s
  /** 输出上限，防止 jmap -histo 巨大输出打爆内存 */
  maxOutputBytes: number;   // 默认 16MB
  cwd?: string;
  env?: Record<string, string>;
  allowDestructive?: boolean;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** 输出超过 maxOutputBytes 时为 true */
  truncated?: boolean;
  /** 落盘产物（perf.data / .hprof / .jfr / .pprof / trace.out） */
  artifacts?: Array<{ path: string; bytes: number }>;
}

export interface AsyncCommandHandle {
  cancel(): Promise<void>;
  wait(): Promise<CommandResult>;
}

export interface ExternalCommandRunner {
  run(executable: string, args: string[], options: CommandRunOptions): Promise<CommandResult>;
  /** 长采样命令（perf record / jstat 连续采样）返回句柄，支持取消 */
  runAsync(executable: string, args: string[], options: CommandRunOptions): Promise<AsyncCommandHandle>;
}

/** 本机执行；DaemonCommandRunner 见 daemon-runner.ts */
export class LocalCommandRunner implements ExternalCommandRunner { /* ... */ }
```

设计要点：

- 使用 `spawn`（非 `exec` + shell），避免 shell 拼接注入；参数校验用于“防误用”，而不是“防注入”
- `CommandRunOptions.validateArgs` 默认开启，但**脚本类命令例外**：`bpftrace -e '<script>'` 必然包含空格、引号、分号、花括号，白名单正则（`^[A-Za-z0-9_./:=,@%+\[\]()-]+$`）会误伤。策略是脚本类工具使用 `-e <file>` 或显式 `rawArgs: true`，仍然不经 shell
- 长采样 / 包装启动复用 `daemon/launch.ts` 的进程组与 `targetPid` 管理：`runAsync` 返回句柄，CLI 收到 `SIGINT` 时向整个进程组 `SIGTERM`，宽限 2s 后 `SIGKILL`
- 临时产物（`perf.data`、`.hprof`、`.jfr`、`.pprof`、`trace.out`）登记到 artifact 列表，失败 / 退出时按配置清理，避免残留大文件
- `maxOutputBytes` 到达上限时终止命令并返回 `truncated: true`，不静默丢数据
- 超时后 `SIGTERM` -> 宽限 2s -> `SIGKILL`，与调试 socket 超时语义一致
- 非零退出码转换为带语义的错误（如 jmap attach 失败 -> `PerfError(AttachFailed)`，附 stderr 摘要与建议）

### 5.5 错误模型

扩展 `src/protocol/errors.ts` 的错误码体系，新增 `PerfErrorType`（独立域，复用 `APIError` 骨架）：

```typescript
// src/perf/errors.ts
export const PerfErrorCode = {
  ToolNotFound: "perf.tool_not_found",
  PermissionDenied: "perf.permission_denied",
  AttachFailed: "perf.attach_failed",
  CommandTimeout: "perf.command_timeout",
  InvalidTarget: "perf.invalid_target",
  UnsupportedPlatform: "perf.unsupported_platform",
  OutputParseError: "perf.output_parse_error",
  TargetNotJvm: "perf.target_not_jvm",
} as const;
```

每个错误必须携带 `suggestions`（修复建议数组），用于 CLI 友好提示。

**与现有 `APIError` 的兼容（v2 修正）**：`src/protocol/errors.ts` 中 `APIError` 的 `code` 是 `number`，而 `PerfErrorCode` 使用字符串，二者不能直接“复用骨架”。二选一：

1. 扩展 `APIError` 构造签名支持 `number | string`（改动小，但会放宽所有既有消费者的类型约束）；
2. `PerfError` 独立继承 `Error`，字段为 `{ type: "perf", code: PerfErrorCode, suggestions, cause }`，由 CLI 统一映射退出码（**推荐**，隔离影响面，不破坏既有错误码）。

无论哪种方案，错误信息与 `suggestions` 必须使用英文（遵循 AGENTS.md），且只暴露 stderr 摘要，不打印原始堆栈给最终用户。

## 6. 配置设计

新增 `PerfConfigSchema`（Zod，遵循项目配置规范），挂到 `AppConfig` 的 `plugins` 之下，并提供独立导出：

```typescript
// src/types/config.ts 扩展
export const PerfConfigSchema = z.object({
  /** 工具路径覆盖：{ jmap: "/path/to/jmap", "py-spy": "/path/to/py-spy" } */
  toolPaths: z.record(z.string(), z.string()).default({}),
  /** JDK 根目录（未指定则自动探测） */
  jdkHome: z.string().optional(),
  /** Go pprof HTTP 端点默认地址（未指定则按目标探测，默认 http://127.0.0.1:6060/debug/pprof/） */
  goPprofEndpoint: z.string().optional(),
  /** Node inspector 端点默认端口（未指定则探测 9229，CDP Profiler 使用） */
  nodeInspectorPort: z.number().int().positive().default(9229),
  /** 命令默认超时（毫秒） */
  timeout: z.number().int().positive().default(30000),
  /** 采样间隔（毫秒，用于 jstat / perf top / py-spy top 连续模式） */
  sampleInterval: z.number().int().positive().default(1000),
  /** 转储/输出目录（jmap -dump、perf.data、报告） */
  outputDir: z.string().default("."),
  /** 允许落盘类命令（-dump、-histo:live、--cpu-prof 产物） */
  allowDestructive: z.boolean().default(false),
  /** 单次命令 stdout/stderr 上限（字节），默认 16MB */
  maxOutputBytes: z.number().int().positive().default(16 * 1024 * 1024),
  /** 是否保留临时产物（perf.data / .hprof / .jfr），默认 false（失败时清理） */
  keepArtifacts: z.boolean().default(false),
  /** 报告脱敏：隐藏绝对路径、环境变量、用户名，默认 true */
  redact: z.boolean().default(true),
  /** 远程 JVM：JMX / JFR streaming 端点（未指定则按目标探测） */
  jmxEndpoint: z.string().optional(),
  /** 是否允许经 daemon 在目标主机执行工具，默认 true */
  useDaemon: z.boolean().default(true),
});
```

**配置挂载注意（v2 修正）**：`src/types/config.ts` 中 `plugins` 是 `z.record(z.string(), z.unknown())`，直接挂 `PerfConfigSchema` 不会获得类型校验。需在 `config/loader.ts` 加载后对 `plugins.perf` 单独 `PerfConfigSchema.parse()`，或把 `plugins` 改为带已知键的联合 schema（推荐前者，改动小且向后兼容）。

**环境变量注意（v2 修正）**：`config/loader.ts` 的环境变量映射是固定白名单（`DEBUGGER_PROTOCOL` / `DEBUGGER_HOST` 等），`DEBUGGER_PERF_*` 目前不会被读取。需新增独立解析：`DEBUGGER_PERF_JDK_HOME`、`DEBUGGER_PERF_TIMEOUT`、`DEBUGGER_PERF_GO_PPROF_ENDPOINT`、`DEBUGGER_PERF_NODE_INSPECTOR_PORT`、`DEBUGGER_PERF_JMX_ENDPOINT`、`DEBUGGER_PERF_OUTPUT_DIR`、`DEBUGGER_PERF_ALLOW_DESTRUCTIVE`。

**工具路径安全**：`toolPaths` 只接受绝对路径，加载时校验文件存在且可执行；不允许通过配置注入 shell 片段。`allowSudo` 不提供配置项——需要提权时由用户在外部完成，工具永不自动 `sudo`。

## 7. 数据模型（统一输出）

所有解析器输出统一模型，供高层 API / 组合 API / 报告层消费：

```typescript
// src/perf/types.ts（核心子集）
export interface HeapSummary {
  vmVersion: string;
  heapConfig: { initial: number; max: number };
  heapUsage: { used: number; committed: number };
  generations: Array<{ name: string; used: number; capacity: number }>;
  gcConfig: { collector: string; threads?: number };
}

export interface HistogramRow {
  className: string;
  instances: number;
  bytes: number;
}

export interface HistogramResult {
  rows: HistogramRow[];
  totalBytes: number;
  totalInstances: number;
  timestamp: Date;
  /** 统计基线（用于 diff） */
  baseline?: HistogramResult;
}

export interface ThreadFrame {
  line: string;
}

export interface ThreadEntry {
  name: string;
  id: string;
  state: "RUNNABLE" | "WAITING" | "TIMED_WAITING" | "BLOCKED" | "UNKNOWN";
  native: boolean;
  frames: ThreadFrame[];
}

export interface ThreadDump {
  timestamp: Date;
  threads: ThreadEntry[];
  deadlocks: Array<Array<string>>;
}

export interface GcSample {
  timestamp: Date;
  s0: number; s1: number; e: number; o: number;
  gcCount: number;
  gcTimeMs: number;
}

export interface GcStats {
  samples: GcSample[];
  avgMinorGcMs: number;
  avgMajorGcMs: number;
  totalGcCount: number;
  totalGcTimeMs: number;
}

export interface CpuProfile {
  tool: "perf" | "async-profiler" | "sample" | "py-spy" | "go-pprof" | "node-cpuprof" | "cdp";
  durationMs: number;
  sampleCount: number;
  /** folded stack 行（火焰图输入），所有采样工具统一产出 */
  foldedStacks: string[];
  /** top 热点函数 */
  hotSpots: Array<{ symbol: string; percentage: number; selfPercentage?: number }>;
}
```

### 7.1 语言专属数据模型

各运行时 profiler 的解析结果统一收敛到上述通用模型（`CpuProfile` / `ThreadDump` / 内存模型），同时保留语言特有字段：

```typescript
// Go（go tool pprof）
export interface GoProfile {
  kind: "cpu" | "heap" | "goroutine" | "block" | "mutex";
  /** 采样时长（cpu profile）或快照时间 */
  durationMs: number;
  totalSamples: number;
  hotSpots: Array<{ function: string; flat: number; cum: number; percentage: number }>;
  /** pprof 原始文件路径（供 go tool pprof -http 二次分析） */
  profileFile?: string;
}

export interface GoroutineDump {
  goroutines: Array<{
    id: number;
    state: string;            // running / waiting / syscall 等
    waitReason?: string;
    stack: string[];
  }>;
  total: number;
}

// Python
export interface PyStackEntry {
  /** py-spy 栈帧，格式 "file.py:line 函数名" */
  frame: string;
}

export interface PyStackTrace {
  threadId: number;
  name: string;
  frames: PyStackEntry[];
}

export interface PythonProfile {
  tool: "py-spy" | "cProfile";
  hotSpots: Array<{ function: string; totalMs: number; percentage: number }>;
  foldedStacks: string[];      // py-spy record 产出
}

export interface MemoryTrace {
  /** tracemalloc 快照 diff 的分配点 */
  topAllocs: Array<{ location: string; sizeBytes: number; count: number }>;
  totalSizeBytes: number;
  peakBytes: number;
}

// Node.js / V8
export interface NodeCpuProfile {
  /** .cpuprofile JSON 解析后的调用树（id -> 函数 -> children） */
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number }; hitCount: number; children: number[] }>;
  samples: number[];
  timeDeltas: number[];
  /** 转出的折叠栈 */
  foldedStacks: string[];
}

export interface GcEvent {
  timestamp: number;
  type: "Scavenge" | "MarkSweepCompact" | "IncrementalMarking" | "Other";
  pauseMs: number;
  heapBeforeMb: number;
  heapAfterMb: number;
}

// 原生（valgrind / heaptrack / gperftools）
export interface MemoryProfile {
  tool: "massif" | "heaptrack" | "gperftools" | "tracemalloc";
  /** 峰值堆内存 */
  peakBytes: number;
  /** 分配点（top alloc sites） */
  topAllocs: Array<{ location: string; sizeBytes: number; count: number }>;
  /** 堆内存随时间序列（massif 快照） */
  timeline: Array<{ t: number; heapBytes: number; heapExtraBytes?: number }>;
}

export interface CallProfile {
  tool: "callgrind" | "gprof" | "gperftools";
  /** 调用树/函数成本 */
  functions: Array<{ function: string; inclusiveMs: number; selfMs: number; calls: number }>;
}

export interface SyscallSummary {
  tool: "strace" | "ltrace" | "bpftrace";
  durationMs: number;
  calls: Array<{ syscall: string; count: number; errors: number; totalMs: number }>;
  totalCalls: number;
}

// ─── v2 补充模型：覆盖 off-CPU、执行轨迹、锁、IO、系统资源与符号质量 ───

export interface ProcessBaseline {
  pid: number;
  runtime: PerfTarget["runtime"];
  cpuPercent: number;
  rssBytes: number;
  pssBytes?: number;
  threadCount: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  /** /proc/<pid>/stat starttime，用于 PID 复用校验 */
  startTime?: number;
}

export interface SystemSnapshot {
  timestamp: Date;
  cpuPercent: number;
  loadAvg: [number, number, number];
  memUsedBytes: number;
  memTotalBytes: number;
  swapUsedBytes?: number;
  cgroup?: { cpuQuota?: number; memoryCurrentBytes?: number; oomEvents?: number };
}

export interface OffCpuProfile {
  tool: "perf" | "async-profiler" | "fgprof" | "bcc";
  durationMs: number;
  totalOffCpuMs: number;
  hotSpots: Array<{ symbol: string; offCpuMs: number; percentage: number; waitReason?: string }>;
  foldedStacks: string[];
}

export interface LockProfile {
  tool: "jstack" | "async-profiler" | "perf-lock" | "helgrind" | "drd";
  durationMs: number;
  contentions: Array<{ lock: string; owner?: string; waiters: number; totalWaitMs: number }>;
  deadlocks: string[][];
  races?: Array<{ location: string; kind: string }>;
}

export interface IoProfile {
  durationMs: number;
  readBytes: number;
  writeBytes: number;
  syscallBreakdown: Array<{ name: string; count: number; totalMs: number }>;
  topFiles?: Array<{ path: string; readBytes: number; writeBytes: number }>;
}

export interface JfrSummary {
  file: string;
  durationMs: number;
  gc: { count: number; totalPauseMs: number; maxPauseMs: number };
  compilation: { totalMs: number; hotMethods: Array<{ method: string; compileMs: number }> };
  threads: { maxThreadCount: number; blockedEvents: number };
  exceptions: Array<{ type: string; count: number }>;
  locks?: LockProfile;
}

export interface TraceSummary {
  file: string;
  durationMs: number;
  goroutines: { max: number; created: number };
  scheduler: { runnableAvg: number; latencyP99Ms: number };
  gc: { count: number; totalPauseMs: number };
  blocking: Array<{ reason: string; totalMs: number }>;
}

export interface SymbolQuality {
  totalSamples: number;
  unknownSamples: number;
  unknownRatio: number;
  hasDebugInfo: boolean;
}
```

### 7.2 运行时与工具能力映射（供组合 API 分发）

组合 API 依据 `PerfTarget.runtime` 自动选择工具链，`checkup` / `cpuProfile` / `heapDiffAnalysis` / `memoryProfile` / `gcAnalysis` / `hang` / `lockAnalysis` 均遵循此映射：

| 能力 | jvm | go | python | js | native |
|------|-----|----|--------|----|--------|
| CPU on-CPU | async-profiler / perf / JFR | pprof cpu / trace | py-spy record / pyinstrument | --cpu-prof / CDP Profiler | perf / gperftools |
| CPU off-CPU | async-profiler wall / JFR | fgprof / trace | py-spy / pyinstrument | CDP Profiler + trace_events | perf off-cpu / bcc offcputime |
| 执行轨迹 | JFR | runtime/trace | viztracer | trace_events | perf sched / ftrace |
| 线程/协程转储 | jstack / jcmd Thread.print | pprof goroutine | py-spy dump | CDP Debugger（需暂停） | gdb / eu-stack / LLDB |
| 内存画像 | jmap -histo / -heap / JFR | pprof heap | tracemalloc / memray / pympler | --heap-prof / CDP HeapProfiler | massif / heaptrack / gperftools |
| GC/运行时 | jstat / JFR | runtime/metrics / trace | 无（解释器） | --trace-gc / perf_hooks | 无 |
| 锁/竞态 | jstack / async-profiler lock / JFR | pprof mutex / block | py-spy（受限） | trace_events | helgrind / drd / perf lock |
| IO/系统调用 | strace / perf trace | pprof / trace | strace / py-spy | trace_events | strace / perf trace / bcc |
| 系统资源 | pidstat / /proc / cgroup | 同左 | 同左 | 同左 | 同左 |
| 符号质量 | JIT 栈 + PreserveFramePointer | pprof 自带符号 | 解释器栈 | CDP 符号 | addr2line / debuginfod / eu-stack |
| 基准测试 | JMH（外部） | go test -bench | pyperf / pytest-benchmark | benchmark.js（外部） | criterion（Rust）/ google-benchmark |
