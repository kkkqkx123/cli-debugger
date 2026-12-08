# 高层 API 与组合 API 设计

## 1. 设计目标

面向三类使用者：

1. **CLI 用户**：通过 `dap perf ...` 子命令完成性能诊断，不写代码
2. **脚本/SDK 用户**：通过 `Debugger.perf` 或 `createPerfAnalyzer()` 编程式调用
3. **自动化集成**：组合 API 输出结构化报告，供 CI / 平台消费

API 分为两层：

- **高层原子 API（能力对象）**：每个对应一类工具/数据源，单一职责
- **组合 API（工作流）**：编排多个原子 API + 调试会话，产出结论性报告

## 2. 入口与门面

### 2.1 独立入口（不依赖调试会话）

```typescript
// 方式一：工厂函数（推荐，独立于调试会话使用）
import { createPerfAnalyzer } from "cli-debugger/perf";

const analyzer = createPerfAnalyzer({
  jdkHome: "/usr/lib/jvm/java-17",
  outputDir: "./artifacts",
  allowDestructive: true,
});

// 按 PID 分析
const target = await analyzer.probe.pid(1234);
const summary = await analyzer.heap.summary(target);
```

### 2.2 SDK 集成入口（复用调试会话上下文）

```typescript
// 方式二：Debugger.perf 访问器（与 query/assert/format 同模式）
import { Debugger, Presets } from "cli-debugger/sdk";

const dbg = await Debugger.connect(Presets.jdwp(5005));
const analyzer = dbg.perf; // 自动关联会话目标

// 会话目标解析：JDWP 通过端口反查 PID 后定位 JVM
const summary = await dbg.perf.heap.summary();      // 无需传 target
const dump = await dbg.perf.threads.dump();
await dbg.perf.gc.sample({ intervalMs: 1000, durationMs: 15000 });
```

`PerfAnalyzer` 统一接口（按 runtime 分发的语言专属 profiler 并列暴露）：

```typescript
export interface PerfAnalyzer {
  probe: PerfProber;            // 进程发现（JVM / Go / Python / Node / 原生）
  cpu: CpuProfiler;             // 通用 CPU 采样（perf / async-profiler）
  heap: HeapAnalyzer;           // JVM 堆分析（jmap）
  threads: ThreadDumper;        // JVM 线程转储（jstack）
  gc: GcMonitor;                // JVM GC 采样（jstat）
  // ── 语言专属 profiler（按 PerfTarget.runtime 选择） ──
  jvm: JvmProfiler;             // JVM 增强：JFR / async-profiler（wall/alloc/lock）
  go: GoProfiler;               // Go：go tool pprof（HTTP，支持远程）
  goTrace: GoTraceProfiler;     // Go：runtime/trace 执行轨迹
  python: PythonProfiler;       // Python：py-spy / cProfile / tracemalloc / pyinstrument / scalene
  node: NodeProfiler;           // Node/V8：--cpu-prof / --heap-prof / --trace-gc / CDP
  nodeDiagnostics: NodeDiagnostics; // Node：诊断报告 / trace_events / perf_hooks
  memory: MemoryAnalyzer;       // 原生内存：massif / heaptrack / gperftools
  native: NativeProfiler;       // 原生增强：cachegrind / helgrind / off-cpu / 符号质量
  syscall: SyscallTracer;       // 系统调用：strace / ltrace / bpftrace / bcc
  system: SystemProbe;          // 系统资源：pidstat / IO / smaps_rollup / cgroup / 容器
  report: PerfReporter;         // 报告输出
  // 组合 API（命名空间）
  compose: {
    checkup(options): Promise<CheckupReport>;
    cpuProfile(options): Promise<CpuProfileResult>;
    cpuDiff(options): Promise<CpuDiffResult>;
    heapDiff(options): Promise<HeapDiffResult>;
    memoryProfile(options): Promise<MemoryProfileResult>;
    gcAnalysis(options): Promise<GcAnalysisResult>;
    jfrAnalysis(options): Promise<JfrAnalysisResult>;
    traceAnalysis(options): Promise<TraceAnalysisResult>;
    lock(options): Promise<LockAnalysisResult>;
    ioProfile(options): Promise<IoProfileResult>;
    hang(options): Promise<HangAnalysisResult>;
    baseline(options): Promise<BaselineResult>;
  };
}
```

按 runtime 的快速入口（推荐脚本场景）：

```typescript
// 语义化按语言直接选择 profiler，避免手动判断 runtime
const jvm = analyzer.jvm;                // runtime === "jvm"（JFR / async-profiler）
const go = analyzer.go;                  // runtime === "go"
const goTrace = analyzer.goTrace;        // runtime === "go"（执行轨迹）
const py = analyzer.python;              // runtime === "python"
const js = analyzer.node;                // runtime === "js"
const native = analyzer.cpu;             // runtime === "native"（perf）
const sys = analyzer.system;             // 任意 runtime 的系统基线
```

## 3. 高层原子 API

### 3.1 PerfProber — 目标发现

```typescript
class PerfProber {
  /** 列出所有 JVM 进程（jps -l -v），含 PID/主类/启动参数 */
  listJvms(): Promise<JvmProcess[]>;

  /** 按 PID 解析目标（检测运行时类型、java.home） */
  pid(pid: number): Promise<PerfTarget>;

  /** 按监听端口反查进程（复用 ProcessDiscoverer.findProcessByPort） */
  byPort(port: number): Promise<PerfTarget>;

  /** 按进程名匹配（复用 findProcessByName） */
  byName(pattern: string): Promise<PerfTarget[]>;

  /** 从调试会话解析（PerfCapable.resolvePerfTargetHint + TargetResolver） */
  fromSession(client: DebugProtocol): Promise<PerfTarget | null>;

  /** 从 Debugger.perf 绑定的当前会话解析 */
  currentTarget(): Promise<PerfTarget | null>;
}

interface JvmProcess {
  pid: number;
  mainClass?: string;
  args: string[];
  jdkHome?: string;
}
```

典型用法：

```typescript
const target = await analyzer.probe.byPort(5005);
// { pid: 3421, runtime: "jvm", jdkHome: "/usr/lib/jvm/java-17", source: "port" }
```

### 3.2 HeapAnalyzer — jmap 堆分析

```typescript
class HeapAnalyzer {
  /** jmap -heap：堆配置与使用摘要 */
  summary(target: PerfTarget): Promise<HeapSummary>;

  /** jmap -histo：对象直方图；live=true 先触发 Full GC */
  histogram(target: PerfTarget, options?: { live?: boolean; top?: number; baseline?: HistogramResult }): Promise<HistogramResult>;

  /** jmap -dump:format=b,file=：堆转储（受 allowDestructive 门禁） */
  dump(target: PerfTarget, options: { file?: string; live?: boolean }): Promise<{ file: string; sizeBytes: number; durationMs: number }>;

  /** 便捷组合：堆摘要 + 直方图一次调用 */
  inspect(target: PerfTarget): Promise<{ summary: HeapSummary; histogram: HistogramResult }>;
}
```

典型用法：

```typescript
const summary = await analyzer.heap.summary(target);
console.log(summary.heapUsage.used, summary.heapUsage.max);
// 直方图 top10
const hist = await analyzer.heap.histogram(target, { top: 10 });
```

### 3.3 ThreadDumper — jstack 线程转储

```typescript
class ThreadDumper {
  /** jstack -l：完整线程转储（含锁信息与死锁检测） */
  dump(target: PerfTarget, options?: { onlyDeadlocks?: boolean }): Promise<ThreadDump>;

  /** 线程状态统计（供报告聚合） */
  stateStats(target: PerfTarget): Promise<{ state: string; count: number }[]>;

  /** 连续多次采样（配合 hangAnalysis），默认 3 次、间隔 3s */
  series(target: PerfTarget, options?: { count?: number; intervalMs?: number }): Promise<ThreadDump[]>;
}
```

典型用法：

```typescript
const dump = await analyzer.threads.dump(target);
if (dump.deadlocks.length > 0) {
  console.log("检测到死锁:", dump.deadlocks);
}
```

### 3.4 GcMonitor — jstat 连续采样

```typescript
class GcMonitor {
  /** 单次采样：jstat -gc -t */
  sampleOnce(target: PerfTarget): Promise<GcSample>;

  /** 连续采样：返回统计结果（内部复用 Poller 语义 + AbortController） */
  sample(target: PerfTarget, options?: {
    intervalMs?: number;   // 默认 1000
    durationMs?: number;   // 默认 10000
    onSample?: (s: GcSample) => void;  // 流式回调
  }): Promise<GcStats>;

  /** 取消进行中的采样 */
  cancel(): void;
}
```

典型用法：

```typescript
const stats = await analyzer.gc.sample(target, {
  intervalMs: 500,
  durationMs: 5000,
  onSample: (s) => trackChart(s), // 前端实时绘图
});
console.log(stats.avgMajorGcMs, stats.totalGcCount);
```

### 3.5 CpuProfiler — CPU 采样画像

```typescript
class CpuProfiler {
  /** perf stat：事件计数（一次短时测量） */
  stat(target: PerfTarget, options?: { durationMs?: number }): Promise<PerfEventCounters>;

  /** perf record + report：调用栈采样画像 */
  profile(target: PerfTarget, options?: {
    durationMs?: number;      // 默认 5000
    frequency?: number;       // 默认 99Hz（perf -F）
    callGraph?: boolean;      // 默认 true（-g）
    outputDir?: string;       // perf.data 落盘位置
  }): Promise<CpuProfile>;

  /** 输出折叠栈（火焰图数据），可直接喂给 flamegraph.pl / speedscope */
  foldedStacks(profile: CpuProfile): string;

  /** 实时采样（perf top），持续输出，可取消 */
  top(target: PerfTarget, options?: { intervalMs?: number }): Promise<AsyncCommandHandle>;
}
```

典型用法：

```typescript
const profile = await analyzer.cpu.profile(target, { durationMs: 8000 });
profile.hotSpots.slice(0, 10).forEach((h) => {
  console.log(h.percentage.toFixed(1) + "%", h.symbol);
});
const folded = analyzer.cpu.foldedStacks(profile); // 火焰图输入
```

### 3.6 GoProfiler — Go 性能分析（go tool pprof）

Go 的分析通过 `net/http/pprof` HTTP 端点抓取 profile 文件（**无需本机权限，支持远程**），再用 `go tool pprof` 解析为 top 文本与折叠栈：

```typescript
class GoProfiler {
  /** 探测目标是否开启 pprof HTTP 端点（默认 http://127.0.0.1:6060/debug/pprof/） */
  detect(target: PerfTarget): Promise<{ endpoint: string; enabled: boolean; profiles: string[] }>;

  /** CPU profile：GET /debug/pprof/profile?seconds=N -> go tool pprof -top */
  cpu(target: PerfTarget, options?: { durationMs?: number; top?: number }): Promise<GoProfile>;

  /** 堆分配分析：/debug/pprof/heap（inuse_space / alloc_space） */
  heap(target: PerfTarget, options?: { sample?: "inuse" | "alloc"; top?: number }): Promise<GoProfile>;

  /** goroutine 转储：/debug/pprof/goroutine?debug=2（类似 jstack for Go） */
  goroutine(target: PerfTarget): Promise<GoroutineDump>;

  /** 阻塞 / 锁竞争分析 */
  block(target: PerfTarget, options?: { durationMs?: number }): Promise<GoProfile>;
  mutex(target: PerfTarget, options?: { durationMs?: number }): Promise<GoProfile>;

  /** 折叠栈导出（inferno / speedscope 输入） */
  foldedStacks(profile: GoProfile): string;
}
```

典型用法：

```typescript
const go = analyzer.go; // runtime === "go"
const prof = await go.cpu(target, { durationMs: 5000, top: 10 });
const gd = await go.goroutine(target); // 排查 goroutine 泄漏
```

### 3.7 PythonProfiler — Python 性能分析（py-spy / cProfile / tracemalloc）

```typescript
class PythonProfiler {
  /** py-spy dump：无侵入栈转储（排查卡死，类似 jstack） */
  dump(target: PerfTarget): Promise<PyStackTrace[]>;

  /** py-spy top：实时采样热点（交互式输出，持续可取消） */
  top(target: PerfTarget, options?: { intervalMs?: number; top?: number }): Promise<AsyncCommandHandle>;

  /** py-spy record：采样 CPU profile（产出折叠栈火焰图） */
  record(target: PerfTarget, options?: { durationMs?: number; outputFile?: string }): Promise<PythonProfile>;

  /** cProfile：进程内执行并解析 pstats（需以模块方式运行程序） */
  runCProfile(command: string[], options?: { top?: number }): Promise<PythonProfile>;

  /** tracemalloc：内存分配追踪（快照 diff） */
  traceMemory(script: string, options?: { snapshot?: boolean }): Promise<MemoryTrace>;

  /** 对象级内存统计（pympler） */
  objects(target?: PerfTarget): Promise<HistogramResult>;
}
```

典型用法：

```typescript
const py = analyzer.python;
const stacks = await py.dump(target);              // 卡死现场
const prof = await py.record(target, { durationMs: 8000 }); // CPU 火焰图
```

### 3.8 NodeProfiler — Node.js / V8 性能分析

双路径：进程启动参数（--cpu-prof 等，需预置）与 **CDP Profiler 域（运行时采集，经现有 js-debug 客户端连接，无需重启进程）**：

```typescript
class NodeProfiler {
  /** 解析已生成的 .cpuprofile JSON（node --cpu-prof 或 CDP 产物） */
  parseCpuProfile(file: string): Promise<NodeCpuProfile>;

  /** 解析 --trace-gc 日志 */
  parseGcLog(file: string): Promise<GcEvent[]>;

  /** CDP 运行时采集：经 cdpEndpoint 调 Profiler.start/stop */
  cdpCpuProfile(target: PerfTarget, options?: { durationMs?: number }): Promise<CpuProfile>;

  /** CDP 堆快照：HeapProfiler.takeHeapSnapshot（归一到 HistogramResult） */
  cdpHeapSnapshot(target: PerfTarget): Promise<HistogramResult>;

  /** 便捷：新进程带采样参数启动（--cpu-prof --heap-prof --trace-gc） */
  launch(command: string[], options?: { profile?: boolean; traceGc?: boolean; outputDir?: string }): Promise<{ pid: number; logDir: string }>;
}
```

典型用法：

```typescript
const js = analyzer.node;
// 运行中 Node 进程：CDP 采集（无需重启）
const prof = await js.cdpCpuProfile(target, { durationMs: 8000 });
// 启动期 profile：解析既有 .cpuprofile
const nodeProf = await js.parseCpuProfile("./isolate-0x….cpuprofile");
```

### 3.9 MemoryAnalyzer — 原生内存分析（valgrind / heaptrack / gperftools）

针对 `runtime === "native"`（C/C++/Rust）目标，与 JVM 的 HeapAnalyzer 对称：

```typescript
class MemoryAnalyzer {
  /** valgrind massif：堆内存曲线 + 峰值 */
  massif(target: PerfTarget, options?: { outputFile?: string; peakInaccuracy?: number }): Promise<MemoryProfile>;

  /** heaptrack：轻量堆分配追踪（需包装启动） */
  heaptrack(command: string[], options?: { outputFile?: string }): Promise<MemoryProfile>;

  /** gperftools heap profiler（tcmalloc + pprof） */
  gperftoolsHeap(target: PerfTarget, options?: { profileFile?: string }): Promise<MemoryProfile>;

  /** valgrind memcheck：内存错误汇总（不深入，仅摘要级） */
  memcheck(command: string[], options?: { outputFile?: string }): Promise<{ errors: number; leaks: Array<{ sizeBytes: number; stack: string[] }> }>;
}
```

### 3.10 SyscallTracer — 系统调用追踪（跨语言）

```typescript
class SyscallTracer {
  /** strace -c -p <pid>：系统调用统计汇总 */
  summary(target: PerfTarget, options?: { durationMs?: number; followFork?: boolean }): Promise<SyscallSummary>;

  /** ltrace -c -p <pid>：库调用统计 */
  librarySummary(target: PerfTarget, options?: { durationMs?: number }): Promise<SyscallSummary>;

  /** bpftrace：运行自定义探测脚本（kprobe/uprobe/tracepoint），输出文本 */
  trace(script: string, options?: { durationMs?: number }): Promise<string>;
}
```

### 3.11 JvmProfiler — JVM 增强（JFR / async-profiler）

```typescript
class JvmProfiler {
  /** JFR：jcmd JFR.start/dump，或直接 jfr print --json 解析已有文件 */
  jfr(target: PerfTarget, options?: { durationMs?: number; file?: string; settings?: string }): Promise<JfrSummary>;
  jfrFromFile(file: string): Promise<JfrSummary>;
  /** JFR streaming（远程/容器）：经 JMX 持续读取事件 */
  jfrStream(target: PerfTarget): Promise<AsyncCommandHandle>;

  /** async-profiler：event = cpu / wall / alloc / lock */
  asyncCpu(target: PerfTarget, options?: { durationMs?: number; event?: "cpu" | "wall" | "alloc" | "lock"; outputFile?: string }): Promise<CpuProfile>;
  wall(target: PerfTarget, options?: { durationMs?: number }): Promise<OffCpuProfile>;
  alloc(target: PerfTarget, options?: { durationMs?: number }): Promise<MemoryProfile>;
  lock(target: PerfTarget, options?: { durationMs?: number }): Promise<LockProfile>;

  /** jinfo：查看 / 动态修改 manageable 参数 */
  jinfo(target: PerfTarget): Promise<{ flags: Array<{ name: string; value: string; manageable: boolean }> }>;

  /** jcmd VM.native_memory：NMT 分类统计（bytes = committed，reservedBytes = reserved；NMT 未启用时抛错） */
  nativeMemory(target: PerfTarget): Promise<{ categories: Array<{ name: string; bytes: number; reservedBytes: number }> }>;
}
```

### 3.12 GoTraceProfiler — Go 执行轨迹与基准

```typescript
class GoTraceProfiler {
  /** /debug/pprof/trace?seconds=N 或 go test -trace */
  trace(target: PerfTarget, options?: { durationMs?: number; outputFile?: string }): Promise<TraceSummary>;
  /** go tool trace 摘要解析 */
  analyze(file: string): Promise<TraceSummary>;

  /** pprof goroutine?debug=2（与 GoProfiler.goroutine 对齐） */
  goroutineProfile(target: PerfTarget): Promise<GoroutineDump>;

  /** fgprof：off-CPU + on-CPU 混合采样 */
  fgprof(target: PerfTarget, options?: { durationMs?: number }): Promise<OffCpuProfile>;

  /** go test -bench + -cpuprofile/-memprofile/-blockprofile/-mutexprofile */
  bench(command: string[], options?: {
    benchTime?: string;
    profiles?: Array<"cpu" | "mem" | "block" | "mutex">;
  }): Promise<GoProfile[]>;
}
```

### 3.13 NodeDiagnostics — Node 诊断报告与事件循环

```typescript
class NodeDiagnostics {
  /** --report-on-fatalerror 或 --report-on-signal + --report-signal（需目标启动时预置参数） */
  report(target: PerfTarget, options?: { signal?: string; outputDir?: string }): Promise<{ file: string; summary: Record<string, unknown> }>;

  /** trace_events：运行时事件时间线 */
  traceEvents(target: PerfTarget, options?: { durationMs?: number; categories?: string[] }): Promise<{ file: string; events: number; top: Array<{ name: string; count: number }> }>;

  /** perf_hooks.monitorEventLoopDelay：经 CDP Runtime.evaluate 注入读取 */
  eventLoopDelay(target: PerfTarget, options?: { durationMs?: number }): Promise<{ p50Ms: number; p99Ms: number; maxMs: number }>;

  /** --heapsnapshot-signal：运行中触发堆快照 */
  heapSnapshot(target: PerfTarget, options?: { signal?: "SIGUSR2"; file?: string }): Promise<{ file: string; sizeBytes: number }>;
}
```

说明：`perf_hooks` / `trace_events` 是进程内 API，外部无法直接读取；实现上通过 CDP `Runtime.evaluate` 注入采集代码，或依赖启动参数（`--trace-event-categories` / `--report-*`）产物。

### 3.14 NativeProfiler / SystemProbe — 原生增强与系统资源

```typescript
class NativeProfiler {
  /** valgrind cachegrind：缓存 / 分支预测 */
  cachegrind(command: string[], options?: { outputFile?: string }): Promise<CallProfile & { cacheMissRate: number }>;
  /** valgrind helgrind / drd：竞态与锁顺序 */
  helgrind(command: string[], options?: { outputFile?: string }): Promise<LockProfile>;
  drd(command: string[], options?: { outputFile?: string }): Promise<LockProfile>;
  /** perf off-cpu / bcc offcputime */
  offCpu(target: PerfTarget, options?: { durationMs?: number }): Promise<OffCpuProfile>;
  /** 符号质量：无符号采样占比、是否具备 debug info */
  symbolQuality(target: PerfTarget, options?: { durationMs?: number }): Promise<SymbolQuality>;
}

class SystemProbe {
  /** 单进程资源基线：CPU / RSS / PSS / 线程数 / IO */
  snapshot(target: PerfTarget): Promise<ProcessBaseline>;
  /** 系统级快照：CPU / load / 内存 / swap / cgroup */
  system(): Promise<SystemSnapshot>;
  /** /proc/<pid>/io + strace 聚合 */
  io(target: PerfTarget, options?: { durationMs?: number }): Promise<IoProfile>;
  /** cgroup v2 指标与 OOM 事件 */
  cgroup(target: PerfTarget): Promise<SystemSnapshot["cgroup"]>;
  /** 容器级 stats（docker / crictl） */
  container(target: PerfTarget): Promise<{ id?: string; cpuPercent?: number; memBytes?: number }>;
}
```

## 4. 组合 API

组合 API 是本次设计的核心价值：单个工具命令（如一次 `jmap -histo`）价值有限，**把多个工具 + 调试会话编排成可复用的诊断工作流**才是面向性能测试场景的交付物。

### 4.1 performanceCheckup — 性能体检（最常用）

一次调用完成"进程确认 -> 内存概览 -> 线程/协程快照 -> GC 采样 -> CPU 采样"全流程，输出一份结构化报告。**内部按 `PerfTarget.runtime` 自动分发工具链**（见 design.md 第 7.2 节映射表），对使用者透明。

```typescript
compose.checkup(target: PerfTarget, options?: {
  /** 每阶段采样时长 */
  cpuDurationMs?: number;   // 默认 5000
  gcDurationMs?: number;    // 默认 10000
  gcIntervalMs?: number;    // 默认 1000
  includeCpuProfile?: boolean; // 默认 true（perf 不可用自动降级）
  outputFile?: string;      // 报告落盘路径
  format?: "json" | "markdown"; // 默认 "json"
}): Promise<CheckupReport>;

interface CheckupReport {
  target: PerfTarget;
  generatedAt: Date;
  sections: {
    process: RuntimeProcess;                 // 来自 PerfProber（按 runtime 探测）
    system?: ProcessBaseline & { snapshot?: SystemSnapshot }; // pidstat / /proc / cgroup
    memory?: MemoryProfile;                  // jvm: jmap -heap/-histo; go: pprof heap; python: tracemalloc; js: CDP heap; native: massif
    threads?: ThreadDump | GoroutineDump | PyStackTrace[];  // jvm: jstack; go: goroutine; python: py-spy
    gc?: GcStats | GcAnalysisResult;         // jvm: jstat; js: --trace-gc; go: runtime/metrics
    cpu?: CpuProfile;                        // 采样器按 runtime 选择（perf / pprof / py-spy / --cpu-prof），不可用时为 undefined
    offCpu?: OffCpuProfile;                  // jvm: async-profiler wall / native: perf off-cpu / go: fgprof
    jfr?: JfrSummary;                        // JVM：JFR 事件聚合（可选）
    lock?: LockProfile;                      // jstack / async-profiler lock / helgrind
    io?: IoProfile;                          // /proc/<pid>/io / strace / bpf
  };
  findings: Finding[];                       // 规则引擎产出的结论
  /** 规则阈值覆盖（可选，配置或调用方传入） */
  ruleOverrides?: Record<string, { threshold?: number; severity?: Finding["severity"] }>;
}

interface Finding {
  severity: "info" | "warning" | "critical";
  code: string;                              // 如 "HEAP_USED_HIGH"
  message: string;
  detail?: string;
}
```

**规则引擎（内置规则）**：根据数据模型自动产出 `Finding`（同一规则作用于跨 runtime 数据）：

| 规则 | 触发条件 | 严重级 | 适用 runtime |
|------|---------|--------|:------------:|
| `HEAP_USED_HIGH` | 堆使用率 > 90% | critical | jvm / go / js / native |
| `HEAP_NEAR_FULL` | 堆使用率 > 70% | warning | 同上 |
| `GC_FREQUENT` | GC 频率 > 1/分钟 或 GC 时间占比 > 10% | critical | jvm / js / go |
| `GC_PAUSE_LONG` | 单次 Major GC > 1s | warning | 同上 |
| `GC_PAUSE_PERCENT_HIGH` | GC 时间占比 > 20% | critical | jvm / js / go |
| `THREAD_DEADLOCK` | 检测到死锁环 | critical | jvm / go / python / js / native |
| `THREAD_BLOCKED_HOT` | BLOCKED 线程/goroutine 占比 > 20% | warning | 同上 |
| `CPU_SYMBOL_POOR` | 采样无符号率 > 30% | info | 全部 |
| `OBJECT_LEAK_HINT` | 同一类实例数 > 1e6 且字节占比 > 30% | warning | jvm / go / python / js |
| `GOROUTINE_LEAK` | goroutine 总数持续增长且大量等待 | warning | go |
| `EVENT_LOOP_BLOCKED` | Node 事件循环延迟 > 100ms（`perf_hooks` / clinic） | warning | js |
| `OFFCPU_HIGH` | off-CPU 占比 > 50% 且集中在少数栈 | warning | 全部 |
| `LOCK_CONTENTION` | 锁等待时间占比 > 10%，或 waiter > 10 | warning | jvm / go / native |
| `LOCK_RACE` | helgrind / drd 检测到数据竞争 | critical | native |
| `IO_WAIT_HIGH` | IO 等待占采样 > 30% | warning | 全部 |
| `JIT_COMPILE_HOT` | JFR 编译耗时占比 > 10% | info | jvm |
| `MEMORY_GROWTH_FAST` | 两次采样堆增长 > 20% | warning | 全部 |
| `CONTAINER_OOM_RISK` | cgroup OOM 事件 > 0 或接近 memory limit | critical | 全部（容器） |

CLI 用法：

```bash
dap perf checkup --pid 3421 --json
dap perf checkup --port 5005 --format markdown --output-file ./checkup.md
dap perf checkup --pid 7777 --format json      # Go 进程：自动走 pprof 工具链
```

### 4.2 cpuProfile — CPU 画像工作流

编排 perf record / report，产出热点与火焰图数据，定位 CPU 热点函数。

```typescript
compose.cpuProfile(target: PerfTarget, options?: {
  durationMs?: number;        // 默认 8000
  frequency?: number;         // 默认 99
  outputDir?: string;         // perf.data / 报告输出
  outputFile?: string;        // 报告文件名
}): Promise<CpuProfileResult>;

interface CpuProfileResult {
  profile: CpuProfile;
  hotSpots: { symbol: string; percentage: number }[];
  /** 折叠栈文本（可存为 .folded 供 flamegraph 渲染） */
  foldedFile?: string;
  /** 报告文件（markdown/json） */
  reportFile?: string;
}
```

### 4.3 heapDiffAnalysis — 堆差异 / 泄漏分析

按 `PerfTarget.runtime` 分发内存工具：JVM 用 `jmap -histo`、Go 用 `pprof heap`、Python 用 `tracemalloc`/`pympler`、Node 用 CDP HeapProfiler、原生用 `massif`/`heaptrack`。以下以 JVM 为例（其余 runtime 内部走同构的 HistogramResult 基线对比）：

```typescript
compose.heapDiff(target: PerfTarget, options?: {
  baseline?: HistogramResult;   // 复用已有基线；缺省则现采一次
  intervalMs?: number;          // 两次采样间隔，默认 10000
  warmup?: boolean;             // 采样前先触发一次 Full GC（-histo:live / Go runtime.GC），默认 true
  top?: number;                 // 只输出增量前 N，默认 20
  thresholdBytes?: number;      // 增量字节阈值，低于则不列为 finding，默认 1MB
}): Promise<HeapDiffResult>;

interface HeapDiffResult {
  runtime: PerfTarget["runtime"];
  baseline: HistogramResult;
  current: HistogramResult;
  /** 增长最多的类（按字节增量降序） */
  growth: Array<{ className: string; instancesDelta: number; bytesDelta: number; growthRate: number }>;
  findings: Finding[];   // GROWTH_* 规则
}
```

典型用法（检测内存泄漏）：

```typescript
const result = await analyzer.compose.heapDiff(target, { intervalMs: 30000, top: 10 });
result.growth.filter((g) => g.growthRate > 0.5).forEach((g) => {
  console.log("疑似泄漏:", g.className, "+" + g.bytesDelta + " bytes");
});
```

### 4.4 memoryProfile — 跨语言内存画像

对任意 runtime 产出统一的内存报告（堆使用 / 分配热点 / 峰值），是 checkup 内存段的独立可复用版本：

```typescript
compose.memoryProfile(target: PerfTarget, options?: {
  durationMs?: number;          // 分配采样时长，默认 5000
  top?: number;                 // 分配热点 top N，默认 20
  outputFile?: string;          // 报告文件
}): Promise<MemoryProfileResult>;

interface MemoryProfileResult {
  runtime: PerfTarget["runtime"];
  tool: "jmap" | "pprof" | "tracemalloc" | "cdp-heap" | "massif" | "heaptrack";
  /** 当前堆/驻留内存 */
  currentBytes: number;
  /** 采样期内峰值 */
  peakBytes: number;
  /** 分配热点（统一 location/bytes/count 结构） */
  topAllocs: Array<{ location: string; bytes: number; count: number }>;
  timeline: Array<{ t: number; bytes: number }>;   // 采样期曲线
  findings: Finding[];          // OBJECT_LEAK_HINT 等
}
```

典型用法：

```typescript
const mem = await analyzer.compose.memoryProfile(target, { durationMs: 10000 });
mem.topAllocs.slice(0, 5).forEach((a) => {
  console.log(a.bytes / 1e6, "MB @", a.location);
});
```

### 4.5 gcAnalysis — GC / 运行时分析

跨运行时统一 GC 画像：JVM 用 `jstat -gc` 连续采样、Node 用 `--trace-gc` 日志、Go 用 `runtime/metrics`（HTTP /debug/metrics 或可执行产物）：

```typescript
compose.gcAnalysis(target: PerfTarget, options?: {
  durationMs?: number;          // 采样时长，默认 15000
  intervalMs?: number;          // 默认 1000
  traceGcLog?: string;          // Node：既有 --trace-gc 日志文件
}): Promise<GcAnalysisResult>;

interface GcAnalysisResult {
  runtime: PerfTarget["runtime"];
  totalGcCount: number;
  totalPauseMs: number;
  avgPauseMs: number;
  /** 最大单次停顿 */
  maxPauseMs: number;
  pausePercent: number;         // GC 时间占比
  findings: Finding[];          // GC_FREQUENT / GC_PAUSE_LONG 规则
}
```

### 4.6 hangAnalysis — 卡顿 / 死锁分析

按 runtime 分发栈转储工具：JVM 用 `jstack` 多次采样、Go 用 `pprof goroutine?debug=2`、Python 用 `py-spy dump`、Node 用调试器栈（CDP Debugger 域，需暂停）：

```typescript
compose.hang(target: PerfTarget, options?: {
  samples?: number;             // 栈采样次数，默认 3
  intervalMs?: number;          // 采样间隔，默认 3000
  cpuProbeMs?: number;          // 附加一次 CPU 采样判断是否自旋，默认 2000
}): Promise<HangAnalysisResult>;

interface HangAnalysisResult {
  runtime: PerfTarget["runtime"];
  dumps: ThreadDump[];          // jvm: jstack; go: goroutine; python: py-spy; js: CDP stack
  verdict: {
    kind: "deadlock" | "blocked" | "spinning" | "waiting" | "unknown";
    confidence: number;         // 0-1
  };
  blockedThreads: ThreadEntry[];   // 跨采样持续 BLOCKED 的线程
  spinningThreads: ThreadEntry[];  // 多次采样栈不变且 CPU 高
  findings: Finding[];
}
```

判定逻辑：

1. 任一 dump 含死锁环 -> `deadlock`
2. 同一线程多次采样栈顶不变且状态 BLOCKED -> `blocked`
3. 同一线程栈不变但 CPU 采样显示高占用 -> `spinning`
4. 同一 dump 中大量线程状态为 WAITING/TIMED_WAITING，且没有高 CPU -> `waiting`
5. 若 off-CPU 采样显示同一栈长期阻塞 -> `blocked`（不再误判为 `spinning`）
6. 其余 -> `unknown`

### 4.7 cpuDiff — CPU 回归对比

```typescript
compose.cpuDiff(baseline: CpuProfile, current: CpuProfile, options?: {
  top?: number;                 // 输出变化最大的 N 项，默认 20
  minDeltaPercent?: number;     // 低于该变化不输出，默认 1
}): Promise<CpuDiffResult>;

interface CpuDiffResult {
  added: Array<{ symbol: string; currentPercent: number }>;          // 新增热点
  removed: Array<{ symbol: string; baselinePercent: number }>;      // 消失热点
  changed: Array<{ symbol: string; deltaPercent: number }>;         // 占比变化
  findings: Finding[];          // CPU_REGRESSION
}
```

### 4.8 jfrAnalysis — JFR 事件分析（JVM）

```typescript
compose.jfrAnalysis(target: PerfTarget, options?: {
  durationMs?: number;          // 默认 15000
  file?: string;                // 已有 .jfr 文件（与 target 二选一）
  include?: Array<"gc" | "compilation" | "threads" | "exceptions" | "locks">;
}): Promise<JfrAnalysisResult>;

interface JfrAnalysisResult {
  summary: JfrSummary;
  findings: Finding[];          // GC_PAUSE_PERCENT_HIGH / JIT_COMPILE_HOT / THREAD_DEADLOCK
}
```

### 4.9 traceAnalysis — Go 执行轨迹

```typescript
compose.traceAnalysis(target: PerfTarget, options?: {
  durationMs?: number;          // 默认 5000
  file?: string;                // 已有 trace 文件
}): Promise<TraceAnalysisResult>;

interface TraceAnalysisResult {
  summary: TraceSummary;
  findings: Finding[];          // GOROUTINE_LEAK / IO_WAIT_HIGH / GC_FREQUENT
}
```

### 4.10 lockAnalysis — 锁 / 竞态分析（跨语言）

```typescript
compose.lock(target: PerfTarget, options?: {
  durationMs?: number;          // 默认 5000
  samples?: number;             // 线程转储次数，默认 3
  tool?: "auto" | "jstack" | "async-profiler" | "perf-lock" | "helgrind" | "drd";
}): Promise<LockAnalysisResult>;

interface LockAnalysisResult {
  runtime: PerfTarget["runtime"];
  profile: LockProfile;
  findings: Finding[];          // LOCK_CONTENTION / LOCK_RACE / THREAD_DEADLOCK
}
```

### 4.11 ioProfile — IO 画像

```typescript
compose.ioProfile(target: PerfTarget, options?: {
  durationMs?: number;          // 默认 5000
  includeSyscalls?: boolean;    // 是否附带 strace 统计，默认 true
  top?: number;                 // 默认 20
}): Promise<IoProfileResult>;

interface IoProfileResult {
  profile: IoProfile;
  system?: SystemSnapshot;
  findings: Finding[];          // IO_WAIT_HIGH
}
```

### 4.12 baselineCompare — 基线对比

```typescript
compose.baseline(target: PerfTarget, options?: {
  capture?: "full" | "cpu" | "memory" | "gc" | "system";
  baselineFile?: string;        // 读取已有基线
  outputFile?: string;          // 保存本次基线
}): Promise<BaselineResult>;

interface BaselineResult {
  capturedAt: Date;
  current: CheckupReport["sections"];
  baseline?: CheckupReport["sections"];
  diff?: {
    cpu?: CpuDiffResult;
    memory?: HeapDiffResult;
    gc?: { pauseDeltaMs: number; countDelta: number };
    system?: { rssDeltaBytes: number; cpuDeltaPercent: number };
  };
  findings: Finding[];
}
```

## 5. 报告输出（performanceReport）

```typescript
interface PerfReporter {
  /** 将任意结果对象转为报告文本；redact 默认开启 */
  toMarkdown(report: object, options?: { redact?: boolean; includeBaseline?: boolean }): string;
  toJson(report: object, options?: { redact?: boolean }): string;
  /** 写文件（路径自动补 outputDir）；返回绝对路径与字节数 */
  save(report: object, options: {
    name: string;
    format: "json" | "markdown";
    redact?: boolean;
  }): Promise<{ file: string; bytes: number }>;
}
```

**报告约定（v2 补充）**：

- **脱敏**：默认隐藏绝对路径、用户名、环境变量、JDBC / HTTP 连接串中的凭据；`.hprof` / `.jfr` 产物只记录路径与大小，不内联内容。
- **时间轴**：所有时间序列（GC / CPU / IO / 内存）统一为“相对采样起点”的毫秒偏移，便于跨工具对齐。
- **降级披露**：报告必须包含 `degradations: Array<{ capability: string; reason: string; suggestion?: string }>`，明确哪些段因权限 / 平台 / 工具缺失被跳过（不能静默省略）。
- **开销披露**：报告头部记录每个工具的 `overheadLevel` 与实际采样时长，便于评估对生产的影响。

报告样例（markdown）：

```markdown
# 性能体检报告
- 目标: PID 3421 (com.example.App), JVM 17.0.8
- 生成时间: 2026-08-07T04:00:00Z
- 开销: jstat(低) 10s, jmap -histo(中) 1.2s, async-profiler(中) 5s

## 堆
- 使用率: 68% (1.1GB / 1.6GB)
- 大对象: byte[] (342MB), String (98MB), ...

## GC
- 采样时长: 10s, Minor GC x 12, Major GC x 1
- 平均 Major GC 停顿: 480ms (warning: 接近阈值)
- GC 时间占比: 18%

## 线程 / Off-CPU
- 总数: 42, RUNNABLE 28, WAITING 10, BLOCKED 4
- 死锁: 无
- off-CPU 热点: socketRead0 42%（等待下游）

## 系统
- CPU: 68%, RSS: 1.4GB, PSS: 1.2GB, 线程: 42
- IO: read 12MB / write 3MB（采样 10s）

## 结论
- [warning] HEAP_NEAR_FULL: 堆使用率 68%
- [warning] GC_PAUSE_LONG: Major GC 平均停顿 480ms
- [info] OFFCPU_HIGH: off-CPU 集中在 socketRead0，疑似下游延迟
```

## 6. API 命名与风格约束

遵循项目 AGENTS.md 约定：

- 类名 `-er`/`-or` 后缀：`PerfProber`、`CpuProfiler`、`HeapAnalyzer`、`ThreadDumper`、`GcMonitor`、`PerfAnalyzer`、`PerfReporter`
- 工厂函数 `create` 前缀：`createPerfAnalyzer`、`createPerfTool`
- 组合 API 挂 `compose` 命名空间，避免与原子 API 混淆
- 所有异步方法使用 `async/await`，错误使用 `APIError`/`PerfError` 体系
- 代码、注释、错误信息一律英文；文档中文

## 7. API 与调试会话的协同场景

性能分析与调试会话可以组合出更强的诊断能力，典型场景：

1. **断点触发时采样**：在断点回调中暂停程序 -> 触发 jstack（确认栈状态）-> 恢复
2. **堆分析前暂停**：JDWP suspend 后执行 `jmap -histo`，保证堆状态稳定（避免并发分配干扰）
3. **GC 采样 + watch**：`dbg.perf.gc.sample()` 与 `dbg.watchExpression` 并行，把 GC 停顿与业务变量变化对齐分析
4. **异常场景复盘**：捕获异常断点 -> 触发 `compose.checkup` 输出现场快照

```typescript
// 场景 2 示例：suspend 后做稳定堆分析
await dbg.pause();
// Debugger.perf 内部已绑定当前会话；也可显式 probe.fromSession(client)
const target = await dbg.perf.probe.currentTarget();
const hist = await dbg.perf.heap.histogram(target!, { live: true });
await dbg.continue();
```

> v2 修正：`Debugger.info` 只暴露 `{ id, protocol, target }`，不包含客户端实例，不能写成 `probe.fromSession(dbg.info.protocol)`；应使用 `probe.currentTarget()`（由 `Debugger.perf` 注入客户端）或显式传入 `client`。

## 8. 能力降级矩阵

按运行时 x 平台给出能力可用性与降级行为：

| 场景 | 内存 | 线程/协程栈 | GC | CPU 采样 | 降级行为 |
|------|:----:|:-----------:|:--:|:--------:|---------|
| Linux + JVM + 权限齐 | jmap 可用 | jstack 可用 | jstat 可用 | async-profiler/perf 可用 | - |
| Linux + JVM + perf 无权限 | 可用 | 可用 | 可用 | 不可用 | checkup 跳过 cpu 段并输出建议 |
| macOS + JVM | 可用 | 可用 | 可用 | async-profiler / sample 替代 | cpu 用 sample/spindump |
| Windows + JVM | 可用（同用户） | 可用 | 可用 | 不可用 | cpu 段输出不支持提示 |
| Go（pprof HTTP 开启） | pprof heap 可用 | goroutine 可用 | runtime/metrics 可用 | pprof cpu 可用 | - |
| Go（未开 pprof 端点） | 不可用 | 不可用 | 不可用 | 不可用 | 提示 import `net/http/pprof` 或加 `-cpuprofile`；需重编译/重启 |
| Python（py-spy 可 attach） | tracemalloc 可用 | py-spy dump 可用 | n/a | py-spy record 可用 | - |
| Python（容器/受限 attach） | cProfile 需代码内 | 不可用 | n/a | 不可用 | 提示用 cProfile 包装运行 |
| Node（CDP --inspect 开启） | CDP heap 可用 | CDP 栈可用 | --trace-gc | CDP cpu 可用 | - |
| Node（未开 inspect） | 不可用 | 不可用 | 不可用 | 不可用 | 提示重启加 `--inspect` 或 `--cpu-prof` |
| 原生 C/C++/Rust | massif/heaptrack 可用 | 无独立转储（走 LLDB） | n/a | perf 可用 | threads 段标记 n/a |
| 远程 JDWP 目标（无 JMX） | Attach 不可用 | 不可用 | 不可用 | 不可用 | 提示在目标主机运行，或开启 JMX / JFR streaming |
| 远程 JDWP + JMX / JFR streaming | JFR 事件可用 | JFR 线程事件 | JFR GC 可用 | 仅 JFR 采样 | 走 `remote.ts`；无需本机 Attach |
| 容器内 JVM + jattach | 可用 | 可用 | 可用 | async-profiler 可用 | 用 jattach / nsenter，cgroup 指标补充 |
| 容器内 JVM（无权限） | 不可用 | 不可用 | 不可用 | 不可用 | 提示挂载 `/proc` 与 `SYS_PTRACE`；HTTP 类不受影响 |
| 远程 Go（pprof 开启） | 可用 | 可用 | 可用 | 可用 | HTTP 直连，无需本机工具链 |
| 远程 Node（CDP 开启） | 可用 | 可用 | 可用 | 可用 | 经 WebSocket CDP |
| Node（未开 inspect） | 不可用 | 不可用 | --trace-gc（需启动参数） | --cpu-prof（需启动参数） | 提示重启加 `--inspect`，或用 `--report-*` 诊断报告 |
| 原生（无 debug info） | 可用 | 可用 | n/a | 可用但符号差 | 输出 `CPU_SYMBOL_POOR`，建议 debuginfod / `-g` 重编译 |

## 9. v2 契约修正与实现前置条件

### 9.1 必须先实现的能力（阻塞项）

1. `PerfTargetHint` + `resolvePerfTargetHint()`：协议侧只提供线索，不承担 PID 探测。
2. 各协议目标获取：Dlv `ProcessPid`、DAP `process` 事件、LLDB `pid()`、JsDebug `cdpPort`。
3. `/proc` 探针：`cmdline` / `status`（uid）/ `stat`（starttime），并做 PID 复用校验。
4. `DaemonCommandRunner` 与 daemon `perf.run` / `perf.resolveTarget` 命令。
5. `PerfError` 类型方案（推荐独立 `Error` + string code + `suggestions`）。

### 9.2 不能沿用的 v1 假设

| v1 假设 | 实际情况 | 修正 |
|---------|---------|------|
| 协议客户端持有目标 PID | Dlv / DebugPy 只持有 host/port；LLDB 未暴露 PID | 先补协议能力，再实现 `PerfCapable` |
| `Debugger.info.protocol` 可解析目标 | `info` 仅 `{ id, protocol, target }` | 用 `probe.currentTarget()` 或显式传 client |
| `APIError` 可直接复用 string code | `APIError.code` 为 `number` | 独立 `PerfError` 或扩展类型 |
| `plugins` 可直接挂 Zod schema | `plugins` 为 `record<string, unknown>` | 单独 `PerfConfigSchema.parse()` |
| `DEBUGGER_PERF_*` 自动生效 | `config/loader.ts` 为固定白名单 | 新增专用环境变量解析 |
| bpftrace 脚本可通过参数白名单 | 脚本含空格、引号、分号 | `rawArgs` / 脚本文件，仍不经 shell |

### 9.3 兼容性

- 所有新增均为可选能力；`supportsPerf()` 为 false 的客户端行为不变。
- `Debugger.perf` 为新增访问器，不影响 `query` / `assert` / `format`。
- `SessionInfo.perfTarget` 为可选字段，不影响现有消费者与 daemon 协议。
- 新错误码使用独立域，不重定义或修改既有 `ErrorCodes`。
