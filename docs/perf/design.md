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
| output text/json/table 格式化 | 新增 report 模式复用 |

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

## 3. 目录结构

新增 `src/perf/` 目录，与 `src/protocol/`、`src/sdk/` 平级：

```text
src/perf/
├── index.ts                 # 模块导出 + 默认工具自动注册
├── types.ts                 # 统一数据模型（PerfTarget、HeapSummary、HistogramRow、ThreadDump、GcSample、CpuProfile、MemoryProfile 等）
├── errors.ts                # PerfError、ErrorType/ErrorCodes 扩展
├── interface.ts             # PerfTool 接口（工具插件契约）
├── registry.ts              # registerPerfTool / getPerfTool / hasPerfTool
├── runner.ts                # ExternalCommandRunner：spawn 执行、超时、输出捕获、退出码语义化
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
│   ├── callgrind.ts         # valgrind callgrind 输出解析
│   ├── massif.ts            # valgrind massif 输出解析
│   ├── heaptrack.ts         # heaptrack 摘要输出解析
│   └── strace-summary.ts    # strace -c 汇总输出解析
├── tools/
│   ├── jdk.ts               # JDK 工具链：基于目标 java.home 解析工具路径、自动版本匹配
│   ├── perf.ts              # perf 工具封装（record/stat/report）
│   ├── go-pprof.ts          # Go pprof：HTTP 端点抓取 + go tool pprof 解析（支持远程）
│   ├── python.ts            # py-spy / cProfile / tracemalloc 封装
│   ├── node.ts              # node --cpu-prof / --heap-prof / --trace-gc / --prof-process 封装
│   ├── valgrind.ts          # valgrind（memcheck/callgrind/massif）封装
│   ├── syscall.ts           # strace / ltrace / bpftrace 封装
│   └── proc.ts              # ps / /proc 轻量探测
├── api/
│   ├── prober.ts            # PerfProber：进程发现（JVM / Go / Python / Node / 原生）
│   ├── cpu.ts               # CpuProfiler：perf 采样画像（原生/跨语言）
│   ├── heap.ts              # HeapAnalyzer：jmap 堆分析（JVM）
│   ├── threads.ts           # ThreadDumper：jstack 线程转储（JVM）
│   ├── gc.ts                # GcMonitor：jstat 连续采样（JVM）
│   ├── go.ts                # GoProfiler：go tool pprof CPU/heap/goroutine/block/mutex
│   ├── python.ts            # PythonProfiler：py-spy / cProfile / tracemalloc
│   ├── node.ts              # NodeProfiler：--cpu-prof / --heap-prof / --trace-gc / CDP
│   ├── memory.ts            # MemoryAnalyzer：valgrind massif / heaptrack / gperftools
│   └── syscall.ts           # SyscallTracer：strace 汇总 / bpftrace 动态追踪
├── compose/
│   ├── checkup.ts           # performanceCheckup 组合 API（按 runtime 分发工具链）
│   ├── cpu-profile.ts       # cpuProfile 组合 API（按 runtime 选择采样器）
│   ├── heap-diff.ts         # heapDiffAnalysis 组合 API（JVM / Python / Go / 原生统一内存基线）
│   ├── memory-profile.ts    # memoryProfile 组合 API（跨语言内存画像）
│   ├── gc-analysis.ts       # gcAnalysis 组合 API（jstat / node --trace-gc / Go GC）
│   └── hang.ts              # hangAnalysis 组合 API
├── report.ts                # performanceReport：报告聚合与输出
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

### 4.1 JDK 工具链（P0，跨平台）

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

### 4.3 Python（P1，py-spy / cProfile / tracemalloc）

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

### 4.4 JavaScript / TypeScript（P1，Node/V8，CDP 原生集成）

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

### 4.5 原生（C/C++/Rust）（P1，valgrind / gperftools / heaptrack）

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

### 4.6 perf（P1，仅 Linux，跨语言通用）

| 子命令 | 用途 | 权限要求 |
|--------|------|---------|
| `perf stat -p <pid>` | 事件级计数（cycles/instructions/cache） | `CAP_PERFMON` 或 `perf_event_paranoid <= 1` |
| `perf record -p <pid> -g` | 调用栈采样 | 同上 |
| `perf report --stdio` / `--stdio --folded` | 采样报告 / 火焰图折叠数据 | 只读 |
| `perf top -p <pid>` | 实时采样（结合监控模式） | 同上 |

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

### 4.9 系统级资源工具（P3，可选，偏运维）

| 工具 | 用途 |
|------|------|
| `sysstat`（pidstat/vmstat/iostat/sar/mpstat） | 系统资源统计基线 |
| `top/htop/atop/glances` | 实时监控 |
| `ss` / `iftop` / `nethogs` / `tcpdump` | 网络连接与流量 |

该类工具与调试 CLI 定位有一定距离，作为 P3 可选能力，仅在 `performanceCheckup` 的 `process` 段补充轻量资源基线（如 `ps` 内存/CPU），不深入。

### 4.10 不支持场景

- 远程调试目标（JDWP 跨主机）：`jmap` 等 Attach 工具只能操作本机进程；**Go pprof（HTTP）与 CDP Profiler 例外，天然支持远程**。远程场景降级为：客户端本地无工具时提示用户，或在远程主机上运行 cli-debugger
- 容器内运行：perf 通常不可用（无 CAP_PERFMON），JVM Attach 可能因 PID namespace 隔离失效；HTTP 类（Go pprof / CDP）不受影响

## 5. 核心接口定义

### 5.1 PerfTool（工具插件契约）

```typescript
// src/perf/interface.ts
export interface PerfTool {
  /** 工具标识，如 "jmap"、"jstack"、"jstat"、"perf" */
  name: string;
  /** 支持的平台：linux / darwin / win32 */
  platforms: string[];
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

### 5.2 PerfTarget（分析目标）

```typescript
// src/perf/types.ts
export interface PerfTarget {
  pid: number;
  name?: string;
  /** 目标类型：jvm / go / python / js / native / unknown */
  runtime: "jvm" | "go" | "python" | "js" | "native" | "unknown";
  /** JVM 专属：解析到的 java.home（用于匹配 JDK 工具） */
  jdkHome?: string;
  /** Go 专属：pprof HTTP 端点（默认 http://127.0.0.1:6060/debug/pprof/，支持远程） */
  pprofEndpoint?: string;
  /** JS 专属：CDP 调试端点（ws://host:port），用于 Profiler/HeapProfiler 域 */
  cdpEndpoint?: string;
  /** Python 专属：进程入口与解释器路径（py-spy 需要解释器信息） */
  pythonPath?: string;
  /** 来源：--pid / --attach host:port / 进程名 */
  source: "pid" | "port" | "name" | "endpoint";
  /** 与调试会话的关联（若由 Debugger 发起） */
  sessionId?: string;
}
```

### 5.3 PerfCapable（协议层可选能力）

遵循 `ExtendedDebugProtocol` 的可选方法 + 能力检测模式，供各协议客户端声明"能定位本地进程/提供 JVM 上下文"：

```typescript
// src/perf/capability.ts
export interface PerfCapable {
  /** 返回本客户端可关联的本地分析目标；纯远程目标返回 null */
  resolvePerfTarget?(): Promise<PerfTarget | null>;
  /** 是否具备性能分析能力（实现 resolvePerfTarget 即为 true） */
  supportsPerf?(): boolean;
}

export function supportsPerf(client: unknown): client is PerfCapable {
  return (
    typeof client === "object" &&
    client !== null &&
    typeof (client as PerfCapable).resolvePerfTarget === "function"
  );
}
```

各协议实现策略：

| 协议 | runtime | resolvePerfTarget 实现 |
|------|:-------:|----------------------|
| JDWP | jvm | 由 `host`/`port` 反查 PID（`ProcessDiscoverer.findProcessByPort`），再探测 JVM 版本与 `java.home` |
| Dlv | go | 会话已持有本地进程（dlv 启动或 attach 的 PID），直接返回；附带探测 `net/http/pprof` 端点 |
| LLDB | native | 会话持有本地目标 PID，直接返回（C/C++/Rust 统一归类 native） |
| DebugPy | python | 会话持有本地调试进程 PID，直接返回（py-spy 依赖解释器信息） |
| JsDebug | js | 会话持有 CDP 端点（`ws://host:port`）或本地 PID，直接返回（CDP Profiler 天然可用） |

目标运行时识别（`TargetResolver`）：依据进程名/命令行特征判断 `runtime`，如 `java`/`kotlin`/`scala` -> jvm、编译出的 Go 二进制特征（`go version` 段）-> go、`python3` -> python、`node` -> js、其余 -> native。

### 5.4 ExternalCommandRunner（命令执行器）

借鉴 LLDB bridge 的子进程生命周期管理，但面向一次性/短时工具命令：

```typescript
// src/perf/runner.ts
export interface CommandRunOptions {
  /** 白名单式参数校验（防止注入），默认拒绝包含 shell 元字符的参数 */
  validateArgs?: boolean;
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
}

export class ExternalCommandRunner {
  async run(executable: string, args: string[], options: CommandRunOptions): Promise<CommandResult>;
  /** 长采样命令（perf record / jstat 连续采样）返回句柄，支持取消 */
  runAsync(executable: string, args: string[], options: CommandRunOptions): Promise<AsyncCommandHandle>;
}
```

设计要点：

- 使用 `spawn`（非 `exec` + shell），避免 shell 拼接注入
- `CommandRunOptions.validateArgs` 默认开启：参数必须匹配 `^[A-Za-z0-9_./:=,@%+\[\]()-]+$`，否则抛 `PerfError(InvalidInput)`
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
});
```

环境变量统一 `DEBUGGER_PERF_` 前缀：`DEBUGGER_PERF_JDK_HOME`、`DEBUGGER_PERF_TIMEOUT`、`DEBUGGER_PERF_GO_PPROF_ENDPOINT`、`DEBUGGER_PERF_NODE_INSPECTOR_PORT` 等。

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
```

### 7.2 运行时与工具能力映射（供组合 API 分发）

组合 API 依据 `PerfTarget.runtime` 自动选择工具链，`checkup` / `cpuProfile` / `heapDiffAnalysis` / `memoryProfile` / `gcAnalysis` 均遵循此映射：

| 能力 | jvm | go | python | js | native |
|------|-----|----|--------|----|--------|
| CPU 采样 | async-profiler / perf | go tool pprof（HTTP） | py-spy record / cProfile | --cpu-prof / CDP Profiler | perf / gperftools |
| 线程/协程转储 | jstack | pprof goroutine | py-spy dump | --inspect 无法直接转储（经调试器） | 无（LLDB 线程视图） |
| 内存画像 | jmap -histo / -heap | pprof heap | tracemalloc / memray / pympler | --heap-prof / CDP HeapProfiler | massif / heaptrack / gperftools |
| GC/运行时 | jstat / jfr | runtime/metrics | 无（解释器） | --trace-gc | 无 |
| 基准测试 | JMH（外部） | go test -bench | pyperf / pytest-benchmark | benchmark.js（外部） | criterion（Rust）/ google-benchmark |
