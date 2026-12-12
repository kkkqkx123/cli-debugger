# 现有语言工具补齐设计方案

状态：**部分实施**（2026-12-12：P0-1 至 P0-7 已落地；P1 分阶段实施见 `plan/active/2026-12-12-p1-high-frequency-tools-phased-design.md`；P2 待实施）
范围：**只补齐已有语言/运行时的工具与能力，不新增语言、不新增运行时枚举、不新增调试协议族**。
关联文档：`docs/perf/README.md`、`docs/architecture/perf-domain.md`、
`docs/tests/language-prerequisites.md`、`docs/archive/remote-support-matrix.md`。

## 一、目标与边界

### 1.1 目标

1. 让“底层已实现但未暴露”的工具进入能力目录，消除实现与对外契约的漂移。
2. 用统一元数据描述每个工具的平台、权限、成熟度、降级路径，避免能力目录只表达“能不能跑”。
3. 为现有 9 个性能运行时补齐高频缺口工具，优先复用现有结果类型与解析器。
4. 把 dotnet / ruby / php 三个实验性调试协议提升到可验证状态；不引入 GDB 调试入口。
5. 建立“能力目录 ↔ 配方 ↔ 工具注册 ↔ 远端支持”四方一致性守护，防止后续再漂移。

### 1.2 非目标

- 不新增运行时（保持 `jvm/go/python/js/rust/dotnet/ruby/php/native` 九项）。
- 不新增语言协议（保持 jdwp/dlv/lldb/debugpy/js-debug/dotnet/ruby/php 八个注册项；通用 DAP 入口单列为开放问题）。
- 不替换现有工具链，不做 GUI，不自动下载或安装第三方工具。
- 不改变现有 69 条能力的名称、参数语义与既有输出字段。
- 不把商业/平台工具做成内置采集器；它们只以 `external` 模式探测与导入产物。

## 二、现状基线

| 维度 | 现状 | 证据 |
|---|---|---|
| 性能运行时 | 9 个 provider：jvm、go、python、js、rust、dotnet、ruby、php、native | `src/perf/runtime/index.ts` |
| 能力目录 | 69 条，且与 `dispatch` 的 69 个 case 一一对应 | `src/perf/catalog/entries.ts`、`src/perf/dispatch.ts` |
| 工具注册 | 28 条默认命令工具（jps…phpspy） | `src/perf/tools/registration.ts` |
| 解析器 | 37 个格式解析器（JVM/Go/Python/Node/PHP/Ruby/.NET/Native/System） | `src/perf/parsers/**` |
| 调试协议 | 5 个完整 + 3 个实验性 | `README.md:15-26` |
| 调试 e2e | java、go、js、python、native；无 dotnet/ruby/php | `tests/e2e/scenarios/` |
| 性能 e2e | jdk、go、python、node、jfr、trace、rust、dotnet、ruby、php、native | `tests/e2e/scenarios/perf/index.ts` |

结论：**目录与 dispatch 已对齐，但“实现—注册—结果契约—远端声明”仍有结构性缺口**，这正是本计划的切入点。

## 三、问题清单（按证据）

### 3.1 已实现但未进入能力面

| 底层实现 | 位置 | 当前可达路径 | 建议 |
|---|---|---|---|
| `MemoryAnalyzer.memcheck()` | `src/perf/analysis/memory.ts` | 无（仅单测） | 新增 `native.memcheck` |
| `runCallgrind()` | `src/perf/tools/valgrind.ts` | 无调用方 | 新增 `native.callgrind` |
| `MemoryAnalyzer.gperftoolsHeap()` | `src/perf/analysis/memory.ts` | 无（仅渲染） | 新增 `native.gperftools` |
| `NativeProfiler.drd()` | `src/perf/analysis/native/index.ts` | 仅 `thread.lock --tool drd` 子选项 | 新增独立 `native.drd` |
| `PythonProfiler.viztracer()` | `src/perf/profilers/python.ts` | 无 catalog 条目 | 补 `python.viztracer` |
| `MemoryTrace` 类型（tracemalloc） | `src/perf/types/profile.ts` | 仅类型定义 | 实现 `python.tracemalloc` |

> `mem.profile` 在 native 目标下已经走 massif，可视为 massif 已达；但缺少 `native.massif` 独立条目，用户无法从目录发现。

### 3.2 输出契约与实现不一致

| 能力 | catalog 标注 | 实际返回 | 影响 |
|---|---|---|---|
| `go.bench` | `GoBench` | `GoProfile[]`（仅 profile 文件，无 ns/op） | 用户拿不到基准数值 |
| `rust.bench` | `BenchmarkResult` | `CallProfile`（criterion 估算） | 类型名不存在，契约不可验证 |
| `native.gdbstack` | `ThreadDump` | `string[]`（gdb 原始行） | 输出形状与目录不符 |

`outputKind` 目前是自由字符串，没有任何类型约束，导致上述漂移无法被测试发现。

### 3.3 工具注册表与实际调用面不一致

- 注册表 28 条，但代码实际调用的还有 `jinfo`、`jattach`、`gdb`、`addr2line`、
  `llvm-symbolizer`、`eu-addr2line`、`cg_annotate`、`heaptrack_print`、
  `dotnet-monitor`、`inferno/flamegraph.pl` 等。
- `OVERHEAD_LEVELS`（`src/perf/security.ts`）与 `DEFAULT_TOOLS`（`src/perf/tools/registration.ts`）是两份需要手工同步的表，新增工具容易漏掉开销等级。
- `php`/`dotnet` profiler 各自实现 `requireConsent`，与 `security.ts` 的统一门禁存在重复和语义差异。

### 3.4 调试侧成熟度断层

- dotnet / ruby / php 是最小 DAP 封装，依赖外部适配器，且没有协议级 e2e（`README.md:24-26`）。
- LLDB 声明支持 `c/cpp/objc/swift/rust`（`src/protocol/lldb/client.ts:184-186`），但 e2e 只覆盖 C。
- 通用 DAP 没有独立注册入口，用户无法接入未内置的适配器。

### 3.5 平台与远端缺口

- Linux 强、Windows/macOS 弱：Windows 缺 ETW/PerfView，macOS 缺 `sample`/Instruments/DTrace/atos。
- `perf` 只接入 stat/record/report/top/offcpu/c2c/lock，缺 mem/sched/kmem/trace/annotate/diff。
- `bcc`/`bpftrace` 只有脚本级 API，未进入能力目录。
- `REMOTE_SUPPORT` 未覆盖 `diagnose`/`watch` 等能力；新增能力容易忘记声明远端语义。

## 四、设计原则

1. **不新增语言，只补工具**：所有改动落在既有 `runtime`、`profilers`、`tools`、`parsers` 目录。
2. **能力名稳定**：新增能力使用 `<runtime>.<tool>` 或 `<domain>.<action>`；旧名称不改，必要时用 `aliases`/`supersededBy`。
3. **结果类型优先复用**：能用 `CpuProfile`/`MemoryProfile`/`CallProfile`/
   `LockProfile`/`OffCpuProfile`/`SyscallSummary`/`ThreadDump`/`PerfArtifact`
   表达就不新增类型。
4. **单一工具定义源**：名称、平台、开销、权限、建议只写一份，注册表与安全门禁都从它派生。
5. **缺件可降级**：每个新工具必须声明 `fallback`（能力名或工具链），不能只报 `tool_not_found`。
6. **外部工具只探测/导入**：商业与平台工具（VTune、JProfiler、JMC、Instruments、ETW、PerfView、Blackfire）不自动安装、不静默运行。
7. **测试先行**：新能力必须具备 catalog 条目、recipe/dispatch、parser、单测、e2e 或负向用例、文档前置条件五件套。

## 五、总体架构

### 5.1 分层与数据流

```
CLI / SDK
  └─ dispatch(capability)
       └─ recipe(capability)                 # 工具优先级、平台、权限、降级
            └─ tool adapter                  # probe → invoke → artifact → cleanup
                 └─ parser                   # text/json/speedscope/callgrind/...
                      └─ result type          # 复用现有 profile/result 类型
                           └─ compose / report / gate / watch
```

现有 `profilers/` 继续承担语言语义（如何采样、如何包裹命令），`parsers/` 只做格式转换，`tools/` 只做探测与执行。新增工具不直接写 `dispatch` 大 switch，而是通过 recipe 表登记。

### 5.2 能力元数据扩展

在 `src/perf/catalog/definition.ts` 的 `PerfCapability` 上增加**可选**字段，保持向后兼容：

```ts
type PerfPlatform = "linux" | "darwin" | "win32";

type PerfRequirement =
  | "ptrace" | "perf_event" | "cap_perfmon" | "cap_sys_ptrace"
  | "root" | "jdk" | "go-toolchain" | "python" | "node" | "dotnet-sdk"
  | "rust-toolchain" | "ruby" | "php"
  | "php-ext:xdebug" | "php-ext:spx"
  | "ruby-gem:vernier" | "ruby-gem:stackprof"
  | "python-pkg:memray" | "python-pkg:py-spy"
  | "npm:clinic" | "npm:0x"
  | "jmh" | "benchmarkdotnet" | "benchstat";

interface PerfCapability {
  // ...现有字段保持不变
  platforms?: PerfPlatform[];
  requires?: PerfRequirement[];
  maturity?: "stable" | "experimental" | "external";
  fallback?: string;          // 失败时推荐的能力名
  aliases?: string[];         // 兼容名
  recipe?: string;            // 与 recipes 表关联
}
```

规则：

- `platforms` 缺省表示全平台，但工具适配器仍会二次探测。
- `maturity: "external"` 的能力只做产物导入，`doctor` 只报告可用性。
- `fallback` 必须指向已存在能力；单测校验。
- `aliases` 只用于兼容，不参与“唯一能力名”统计。

### 5.3 单一工具定义源

将 `tools/registration.ts` 与 `security.ts` 的重复信息收敛为一份 `ToolDefinition`：

```ts
interface ToolDefinition {
  name: string;
  executable?: string;
  platforms?: PerfPlatform[];
  overhead: "low" | "medium" | "high" | "stw";
  consent?: "none" | "high-overhead";
  requires?: PerfRequirement[];
  suggestions?: string[];
  outputFormats?: string[];   // text/json/speedscope/callgrind/...
  cleanup?: "always" | "on-failure" | "never";
}
```

`registerPerfTool` 与 `overheadFor` 都从该定义派生；`OVERHEAD_LEVELS` 保留为兼容查询的回退表。新增工具必须同时通过“定义存在性”与“开销等级存在性”单测。

### 5.4 配方表（recipe）

新增 `src/perf/recipes.ts`，描述“能力如何落地”，而不是把逻辑塞进 `dispatch`：

```ts
interface CapabilityRecipe {
  capability: string;
  tools: string[];            // 按优先级排列，首个为主工具
  parser?: string;            // 解析器标识
  output: PerfResultKind;     // 受控结果枚举（见 5.5）
  fallback?: string;          // 能力名
  platforms?: PerfPlatform[];
  consent?: "none" | "high-overhead";
  remote?: RemoteSupport;     // 与 REMOTE_SUPPORT 合并校验
}
```

迁移策略：

- P0 只新增表与一致性测试，不改变现有 `dispatch` 行为。
- P1 逐项把 switch case 改为 `recipe → executor`，保留旧 case 作为过渡。
- P2 全部迁移后删除重复分支。

### 5.5 结果类型收敛

新增类型只允许以下三类，其余一律复用：

| 新增类型 | 用途 | 字段最小集 |
|---|---|---|
| `BenchmarkResult` | JMH/benchstat/BenchmarkDotNet 基准 | `tool`、`runtime`、`benchmarks[]`、`comparison[]?` |
| `NativeMemoryCheckResult` | memcheck 错误与泄漏 | `tool: "memcheck"`、`errors`、`leaks[]`、`findings[]` |
| `ObjectLayoutResult`（P2） | JOL 对象布局 | `classes[]`（name、fields[]、sizeBytes、alignment） |

工具结果映射：

| 新能力 | 结果类型 | 处理 |
|---|---|---|
| `native.callgrind` / `native.gprof` | `CallProfile` | 复用（`tool: callgrind/gprof` 已在 union） |
| `native.gperftools` / `python.memray` | `MemoryProfile` | 复用；`memray` 需扩 union |
| `python.tracemalloc` | `MemoryTrace` | 复用已有类型 |
| `python.viztracer` / `node.prof` | `CpuProfile` | 复用（`viztracer` 需扩 union；`node.prof` 复用 `node-cpuprof`） |
| `ruby.vernier` | `CpuProfile` / `ThreadDump` | 复用 |
| `php.trace` | `CallProfile` | 复用；`xdebug` 需扩 union |
| `native.sample`（macOS） | `CpuProfile` | 复用 `tool: "sample"`（已存在） |
| `native.bcc.offcputime` / `native.bpftrace.offcpu` | `OffCpuProfile` | 复用 `tool: "bcc"`（已存在） |
| `native.bcc.syscount` / `bpftrace` | `SyscallSummary` | 复用 `tool: "bpftrace"`（已存在） |
| `dotnet.sos` 扩展 | `HistogramResult` / `ThreadDump` | 复用 |
| `jvm.jfr.events` | `JfrSummary` | 扩展可选字段，不新增类型 |
| `clinic` / `0x` / `PerfView` / `Instruments` / `VTune` | `PerfArtifact` | 只做产物导入 |

同时把 catalog 的 `outputKind: string` 改为受控 `PerfResultKind` 枚举，并在单测里对每个能力断言返回对象的关键字段形状。P0 先修正三处已知漂移：

- `go.bench` → `GoProfile[]`
- `rust.bench` → `CallProfile`
- `native.gdbstack` → `string[]`

> 是否把 `rust.bench` 迁移到 `BenchmarkResult` 属于破坏性变更，放 P2 讨论；P0 只修契约。

### 5.6 平台能力预检

在 `src/perf/diagnostics/doctor.ts` 增加 `probePlatformCapabilities()`，输出统一结构，供 `doctor`/`checkup`/`capabilities` 展示：

| 平台 | 探测项 |
|---|---|
| Linux | `kernel.yama.ptrace_scope`、`kernel.perf_event_paranoid`、`CAP_PERFMON`/`CAP_SYS_PTRACE`、`/proc` 可见性、cgroup v2 |
| macOS | `task_for_pid` 权限、SIP、DTrace 可用性、`sample`/`atos` 是否存在 |
| Windows | 管理员令牌、ETW 会话创建权限、PDB 符号路径 |

探测结果只读、零采样，失败不阻塞 doctor。

### 5.7 安全、错误与降级

- 统一走 `requireDestructiveConsent()`；删除 php/dotnet 内部重复的 `requireConsent`。
- 新工具的 `overhead` 必须登记：memray、vernier、jmh、benchstat、
  benchmarkdotnet、gprof、gperftools 采集、perf mem/sched/kmem、
  bcc/bpftrace 脚本、Xdebug trace、V8 `--prof`。
- 错误码映射固定：

| 场景 | 错误码 | 必带建议 |
|---|---|---|
| 工具缺失 | `perf.tool_not_found` | 安装方式 + `fallback` 能力名 |
| 平台不符 | `perf.unsupported_platform` | 支持平台列表 |
| 权限不足 | `perf.permission_denied` / `perf.attach_failed` | ptrace/CAP 建议 |
| 输出格式漂移 | `perf.output_parse_error` | 保留原始产物路径 |
| 未实现/不支持 | `perf.not_implemented` | 替代能力 |
| 破坏性未确认 | `perf.permission_denied` | `--allow-destructive` + `--yes` |

每个新能力在 recipe 中必须声明 `fallback`。示例：
`python.memray → python.tracemalloc`、`native.bcc.offcputime → cpu.offcpu`、
`ruby.vernier → ruby.cpu`、`dotnet.bench → dotnet.cpu`。

## 六、分语言工具补齐

命名约定：`<runtime>.<tool>` 表示工具专属能力；`<domain>.<action>` 表示跨语言能力。阶段定义见第七节。

### 6.1 JVM（java/kotlin/scala）

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `jvm.jmh` | 运行用户 JMH 命令 → 解析 JSON/CSV | `BenchmarkResult`（新） | JDK + jmh，三平台 | P1 |
| `jvm.jfr.events` | 扩展现有 `jfr print --json` 解析：分配、socket、锁、异常 | `JfrSummary` 扩展字段 | JDK 14+ | P1 |
| `jvm.nmt.diff` | 两次 `vm.nmt` 采样对比 | `NativeMemoryDiff`（新，P2） | NMT 启用 | P2 |
| `jvm.jol` | JOL CLI/jar 输出 JSON | `ObjectLayoutResult`（新） | 外部 JOL jar | P2 |
| `jvm.jhsdb` | `jhsdb jstack/clhsdb` | `ThreadDump` | JDK 自带 | P2 |
| `jvm.jmc.import` | 导入 JMC 生成的 JFR/报告 | `PerfArtifact` | external | P2 |

复用：`async-profiler`、`JFR/JMX`、`jps/jmap/jstack/jstat/jcmd/jinfo/jattach/jstatd` 保持不变，不重复造能力。

### 6.2 Go

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `go.benchstat` | `go test -bench` 输出 → benchstat（缺失时内置中位数/Welch 对比） | `BenchmarkResult` | Go 工具链 | P1 |
| `go.pprof.diff` | 两次 pprof（cpu/heap/alloc）→ 复用 `cpu-diff`/`heap-diff` | `CpuProfile`/`HeapDiffResult` | Go 工具链 | P1 |
| `go.trace.events` | `runtime/trace` 细分：goroutine 状态、调度延迟、GC | `TraceAnalysisResult` 扩展 | Go 工具链 | P2 |
| `go.escape` | `go build -gcflags=-m` 文本 → findings | `DiagnoseReport`/文本 | Go 工具链 | P2 |
| `go.gops` | `gops` 进程栈/GC | `ThreadDump`/`GcStats` | external | P2 |

P0 修正：`go.bench` 目前只返回 `GoProfile[]`（profile 文件句柄），catalog 却标注 `GoBench`；先修契约，P1 再补基准数值解析。

### 6.3 Python

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `python.viztracer` | 已有 `viztracer` 包装器，补 catalog/dispatch | `CpuProfile`（扩 tool） | `pip install viztracer` | P0 |
| `python.memray` | `memray run` → `memray flamegraph --json` | `MemoryProfile`（扩 tool） | `pip install memray` | P1 |
| `python.tracemalloc` | 目标进程内 `tracemalloc` 快照（需注入脚本） | `MemoryTrace`（已有） | 标准库 | P1 |
| `python.gc` | `gc.get_stats`/对象计数 | `GcStats` | 标准库 | P2 |
| `python.instrument`（HTML） | 扩展现有参数 `--format html` | `PerfArtifact` | 已有工具 | P2 |

降级：`memray` 缺失 → `python.tracemalloc` → `mem.profile`；`viztracer` 缺失 → `python.record`。

### 6.4 Node / JavaScript

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `node.prof` | `node --prof` → `node --prof-process` 文本/JSON | `CpuProfile`（复用 `node-cpuprof`） | Node 自带 | P1 |
| `node.heap.diff` | 两次 CDP 堆快照/SIGUSR2 快照对比 | `HeapDiffResult` | Node 自带 | P1 |
| `node.clinic` | clinic doctor/flame/bubbleprof/heapprofiler | `PerfArtifact`（可解析时附 `CpuProfile`） | external npm | P2 |
| `node.0x` | 0x 火焰图产物 | `PerfArtifact` | external npm | P2 |
| `node.trace-events` | `--trace-event-categories` → Chrome trace JSON | `PerfArtifact` | Node 自带 | P2 |

降级：`node.prof` 失败 → `node.cpu`（CDP）；`clinic`/`0x` 缺失 → CDP 采样。

### 6.5 .NET

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `dotnet.bench` | 运行 BenchmarkDotNet 项目 → 解析 report CSV/MD | `BenchmarkResult` | dotnet SDK | P1 |
| `dotnet.gcdump.diff` | 两次 `dotnet-gcdump` 对比 | `HeapDiffResult` | 已有工具 | P1 |
| `dotnet.sos` | 扩展 SOS：`dumpasync`/`syncblk`/`eeheap`/`gcroot` | `ThreadDump`/`HistogramResult` | dotnet-dump | P1 |
| `dotnet.trace.providers` | provider 预设（GC/ThreadPool/ASP.NET/Http） | `PerfArtifact`/`CpuProfile` | 已有工具 | P1 |
| `dotnet.counters.custom` | 自定义 counters 列表 | `DotnetCounters` | 已有工具 | P2 |
| `dotnet.etw.import` | Windows ETW/PerfView 产物导入 | `PerfArtifact` | external/Windows | P2 |

调试补齐见第七节；`dotnet-monitor` 保持端点模式，不新增采集器。

### 6.6 Ruby

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `ruby.callgrind` | `ruby-prof --printer=callgrind` → 复用 callgrind parser | `CallProfile` | ruby-prof | P1 |
| `ruby.vernier` | Vernier 采集（Ruby 3.3+） | `CpuProfile`/`ThreadDump` | `gem install vernier` | P1 |
| `ruby.gc` | `GC.stat`/ObjectSpace 统计 | `GcStats` | 标准库 | P2 |

降级：`vernier` 缺失 → `ruby.cpu`（rbspy）→ `ruby.instrument`（stackprof）。

### 6.7 PHP

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `php.trace` | Xdebug `mode=trace` → `.xt` 解析 | `CallProfile`（扩 tool） | xdebug | P1 |
| `php.gc` | `gc_status`/OPcache/JIT 状态 | `GcStats`/诊断 | 标准库 | P2 |
| `php.fpm` | php-fpm status/慢日志解析 | `ThreadDump`/诊断 | FPM | P2 |
| `php.blackfire.import` | Blackfire JSON/HTML 导入 | `PerfArtifact` | external | P2 |

降级：`php.trace` 缺失 → `php.xdebug`（cachegrind）→ `php.cpu`（phpspy）。

### 6.8 Native（C/C++/Rust）

| 能力 | 数据源/配方 | 结果 | 依赖/平台 | 阶段 |
|---|---|---|---|---|
| `native.memcheck` | 接入已有 `runMemcheck` | `NativeMemoryCheckResult`（新） | valgrind/Linux | P0 |
| `native.callgrind` | 接入已有 `runCallgrind` | `CallProfile` | valgrind/Linux | P0 |
| `native.massif` | 独立条目（复用 massif） | `MemoryProfile` | valgrind/Linux | P0 |
| `native.drd` | 独立能力（复用 `drd`） | `LockProfile` | valgrind/Linux | P1 |
| `native.gperftools` | `LD_PRELOAD`/`HEAPPROFILE` 采集 + 已有渲染 | `MemoryProfile` | gperftools/Linux | P1 |
| `native.gprof` | `-pg` 编译运行 → `gmon.out` | `CallProfile`（tool: gprof） | gprof/Linux | P1 |
| `native.perf.mem` | `perf mem record/report` | `PerfArtifact`/findings | perf/Linux | P1 |
| `native.perf.sched` | `perf sched record/latency` | `ThreadDump`/findings | perf/Linux | P1 |
| `native.perf.kmem` | `perf kmem stat` | `MemoryProfile`/findings | perf/Linux | P2 |
| `native.perf.trace` | `perf trace` | `SyscallSummary` | perf/Linux | P2 |
| `native.perf.annotate` | `perf annotate` | `PerfArtifact` | perf/Linux | P2 |
| `native.perf.diff` | `perf diff` | `BenchmarkResult`/findings | perf/Linux | P2 |
| `native.bcc.offcputime` | bcc `offcputime` | `OffCpuProfile` | bcc/Linux | P1 |
| `native.bcc.biolatency` | bcc `biolatency` | `IoProfile`/findings | bcc/Linux | P1 |
| `native.bcc.syscount` | bcc `syscount` | `SyscallSummary` | bcc/Linux | P1 |
| `native.bpftrace.profile` | 预置脚本库 | `CpuProfile` | bpftrace/Linux | P1 |
| `native.bpftrace.offcpu` | 预置脚本库 | `OffCpuProfile` | bpftrace/Linux | P1 |
| `native.eu-stack` | `eu-stack -p` | `ThreadDump` | elfutils | P2 |
| `native.pstack` | `pstack` | `ThreadDump` | Linux | P2 |
| `native.sample` | macOS `sample` | `CpuProfile`（tool: sample） | macOS | P2 |
| `native.atos` | macOS 符号化 | 符号化结果 | macOS | P2 |
| `native.instruments.import` | Instruments trace 导入 | `PerfArtifact` | external/macOS | P2 |
| `native.dtrace` | DTrace 脚本 | `PerfArtifact` | external/macOS | P2 |
| `native.vtune.import` | VTune CSV/报告导入 | `PerfArtifact` | external | P2 |
| `native.sanitizers` | ASan/TSan/MSan 输出解析 | findings | 编译选项 | P2 |

Rust 只补 `native` 通道下的工具，不新增 Rust 专属采集器；`rust.cpu/heap/flame/bench/dhat` 保持现状，P0 修正 `rust.bench` 的 outputKind。

### 6.9 跨语言

| 能力 | 说明 | 结果 | 阶段 |
|---|---|---|---|
| `benchmark.compare` | 对比两次 `BenchmarkResult`（JMH/benchstat/BDN） | `BenchmarkResult.comparison` | P1 |
| `profile.diff` | 通用 CPU/内存 diff，复用 `cpu-diff`/`heap-diff` | 现有 diff 结果 | P1 |
| `symbolize` | 显式符号化能力（`native.symbols` 目前只是质量检查） | 符号化后的 `CpuProfile` | P1 |
| `profile.merge` | 多进程/多采样合并 | `CpuProfile` | P2 |
| `system.iostat`/`system.vmstat` | 在 `/proc` 之外补 `iostat`/`vmstat`/`mpstat` | `SystemSnapshot` 扩展 | P2 |

## 七、调试域补齐（已有语言）

调试侧不新增语言，只把已有协议的工具链与验证补齐。

| 语言 | 现状 | 补齐项 | 阶段 |
|---|---|---|---|
| .NET | DAP(coreclr) 最小封装，外部适配器 | 适配器托管（command/args/env/port/waitFor）、异常断点、hitCount、source path 映射、协议级 e2e | P1 |
| Ruby | DAP(ruby) 最小封装 | 适配器托管、异常断点、变量递归、协议级 e2e | P1 |
| PHP | DAP(php) 最小封装 | 适配器托管 + 协议级 e2e；P2 评估 Xdebug DBGp 直连 | P1/P2 |
| LLDB | 声明 c/cpp/objc/swift/rust | 为 objc/swift/rust 增加启动/断点/变量 e2e（工具链存在时执行） | P1 |
| 通用 DAP | 未注册 | 可选注册 `dap`，用户提供适配器端点，不绑定语言 | 开放问题 |
| GDB | 仅性能采样用 `gdb -batch` | **不引入 GDB 调试入口**，保持 LLDB 单一原生调试路径 | 非目标 |

适配器托管设计（不绑定具体语言）：

```ts
interface DapAdapterLaunch {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  host?: string;
  port?: number;
  waitForPortMs?: number;
  shutdown?: "process" | "request";
}
```

- 先探测外部适配器是否存在；缺失时 `tool_not_found` + 安装建议，测试 skip。
- 托管拉起只在 daemon 本地目标启用；远端仍按现有 `remote-support-matrix.md` 的“附加指引”处理。
- 三个实验协议的 e2e 均采用“探测优先、缺件跳过、负向常绿”。

## 八、实施阶段

### 阶段 P0：契约修复与已实现能力接入

| 编号 | 任务 | 主要文件 | 验收 |
|---|---|---|---|
| P0-1 | 修正 `go.bench`/`rust.bench`/`native.gdbstack` 的 outputKind | `src/perf/catalog/entries.ts` | 目录与实际返回类型一致 |
| P0-2 | 接入 `memcheck`/`callgrind`/`gperftools`/`viztracer` | `memory.ts`、`valgrind.ts`、`dispatch.ts` | 四个能力可运行 |
| P0-3 | 新增 `native.massif`；`native.drd` 复用 `thread.lock` 并标注 | `catalog/entries.ts`、`dispatch.ts` | 目录可发现 |
| P0-4 | `PerfCapability` 增加 `platforms/requires/maturity/fallback` 等字段 | `catalog/definition.ts` | 类型兼容 |
| P0-5 | 工具定义单一来源 + `OVERHEAD_LEVELS` 一致性测试 | `tools/registration.ts`、`security.ts` | 漏登记时测试失败 |
| P0-6 | 补全 `REMOTE_SUPPORT`（含 `diagnose`）并加守护测试 | `dispatch.ts`、`__tests__` | 远端语义完整 |
| P0-7 | 更新文档矩阵与计划索引 | `README.md`、`docs/**` | 文档与目录一致 |

### 阶段 P1：高频工具补齐

| 语言 | 任务 |
|---|---|
| JVM | `jvm.jmh`、`jvm.jfr.events` |
| Go | `go.benchstat`、`go.pprof.diff` |
| Python | `python.memray`、`python.tracemalloc` |
| Node | `node.prof`、`node.heap.diff` |
| .NET | `dotnet.bench`、`dotnet.gcdump.diff`、`dotnet.sos` 扩展、`dotnet.trace.providers`；调试提升 |
| Ruby | `ruby.callgrind`、`ruby.vernier`；调试提升 |
| PHP | `php.trace`；调试提升 |
| Native | `native.gperftools`、`native.gprof`、`native.perf.mem/sched`、bcc/bpftrace 一级化、`native.eu-stack/pstack` |
| 通用 | `benchmark.compare`、`profile.diff`、`symbolize` |

### 阶段 P2：平台与外部工具

| 类别 | 任务 |
|---|---|
| macOS | `native.sample`、`native.atos`、`native.instruments.import`、`native.dtrace` |
| Windows/.NET | `dotnet.etw.import`、PerfView/ETW 预检 |
| 商业工具 | `jvm.jmc.import`、`native.vtune.import`、`php.blackfire.import`、JProfiler/YourKit 探测（只检测） |
| 高级（JVM） | `jvm.jol`、`jvm.jhsdb`、`jvm.nmt.diff` |
| 高级（其他） | `go.trace.events`、`go.escape`、`node.clinic`、`node.0x`、`profile.merge`、`native.sanitizers` |
| 调试 | PHP DBGp 直连评估、通用 DAP 入口（若开放问题结论为“纳入”） |

## 九、文件落点

| 类型 | 文件 |
|---|---|
| 元数据 | `src/perf/catalog/definition.ts`、`src/perf/catalog/entries.ts` |
| 配方 | `src/perf/recipes.ts`（新增） |
| 工具定义 | `src/perf/tools/registration.ts`、`src/perf/tools/command-tool.ts` |
| 新采集器（语言） | `src/perf/tools/{jmh,memray,node-prof,benchstat,benchmarkdotnet,vernier,xdebug-trace}.ts` |
| 新采集器（系统） | `src/perf/tools/{gperftools,gprof,perf-extra,macos,etw}.ts` |
| 新解析器 | 按分语言小节在 `src/perf/parsers/<runtime>/` 下新增对应文件 |
| 类型 | `src/perf/types/{benchmark,native}.ts`（新增）、`profile.ts`（tool union 扩展） |
| 接入 | `src/perf/profilers/*`、`src/perf/runtime/*`、`src/perf/analysis/*` |
| 路由 | `src/perf/dispatch.ts` |
| 诊断 | `src/perf/diagnostics/doctor.ts`、`src/perf/security.ts` |
| 测试 | `src/perf/**/__tests__`、`tests/e2e/scenarios/perf/*`、`tests/e2e/scenarios/{java,go,js,python,native}` |
| 调试 | `src/protocol/{dotnet,ruby,php}/client.ts`、`src/protocol/dap/*`、`src/daemon/launch.ts` |
| 文档 | `docs/tests/language-prerequisites.md`、`docs/perf/README.md`、`README.md`、`docs/README.md` |

不新增运行时目录、不新增 `PerfRuntime` 枚举值、不新增语言文档目录。

## 十、测试策略

### 10.1 一致性守护（新增单测）

1. **目录 ↔ dispatch**：每个 `implemented: true` 的能力必须能在 dispatch 或 recipe 中解析。
2. **目录 ↔ 远端**：每个能力必须出现在 `REMOTE_SUPPORT` 或 `TARGET_FREE_CAPABILITIES`。
3. **目录 ↔ 工具定义**：`requires`/`platforms` 引用的工具必须在 `ToolDefinition` 中存在。
4. **fallback 有效性**：`fallback` 必须指向已注册能力，且不能自引用。
5. **outputKind 形状**：对每个能力构造最小结果，断言关键字段存在（P0 先覆盖三个已漂移能力）。
6. **开销等级**：`DEFAULT_TOOLS` 中每个工具必须在 `OVERHEAD_LEVELS` 或定义中有等级。

### 10.2 单元测试

- 每个新 parser 至少 2 个夹具：正常输出、格式漂移/空输出。
- 每个新工具适配器：存在/缺失/权限拒绝/超时四种分支。
- 每个 recipe：平台不符、降级路径、破坏性未确认。

### 10.3 e2e

- 探测优先：`hasCommand` 缺失即 skip，不视为回归。
- 正向：JMH/benchstat/BDN、memray/tracemalloc、V8 `--prof`、Vernier、Xdebug trace、gperftools/gprof、perf mem/sched、bcc/bpftrace。
- 负向：非法目标、ptrace 受限、工具缺失、破坏性未确认，断言错误码与建议。
- 调试：dotnet/ruby/php 各至少 1 条正向 + 1 条负向；LLDB 的 Rust/Swift/ObjC 在工具链存在时执行。
- 跨语言：`benchmark.compare`、`profile.diff`、`cross-language-trend` 增加基准维度。

### 10.4 CI 矩阵

- Linux：全量单测 + 性能 e2e（主战场）。
- macOS：JDK/dotnet/node/native sample/atos 冒烟；Valgrind 缺件 skip。
- Windows：JDK/dotnet/cargo/node 冒烟；perf/valgrind/bcc skip。

## 十一、验收标准

1. 新增能力满足五件套：catalog 条目、recipe/dispatch、parser、单测、e2e 或负向用例。
2. 现有 69 条能力的名称、参数、既有输出字段不变；新增字段一律可选。
3. 所有缺件路径返回 `tool_not_found` + 安装建议 + `fallback`；
   权限不足返回 `permission_denied`/`attach_failed`；平台不符返回 `unsupported_platform`。
4. `doctor` 能报告平台能力（ptrace/perf_event/ETW/Instruments）与新工具可用性。
5. `npm run build`、`npm run typecheck`、`npm test` 通过；性能 e2e 缺件时 skip 而非失败。
6. 调试侧：dotnet/ruby/php 至少各 1 条协议级 e2e；LLDB 的 objc/swift/rust 至少各 1 条启动+断点场景（工具链存在时）。
7. 文档更新：`README.md` 协议矩阵、`docs/tests/language-prerequisites.md`、`docs/perf/README.md`、`docs/README.md` 计划索引。

## 十二、风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 外部工具版本漂移 | parser 失败 | 版本探测 + 夹具 + 保留原始产物 + `output_parse_error` 建议 |
| 商业/平台工具不可自动化 | 无法保证 e2e | `external` 模式，只探测/导入，测试 skip |
| 高开销工具误用 | 生产停顿 | 统一 consent + 默认拒绝 + `fallback` 低开销替代 |
| 类型膨胀 | 维护成本 | 优先复用；新增类型需评审并限制字段 |
| 跨平台 CI 成本 | 覆盖不足 | Linux 全量，macOS/Windows 冒烟 + 缺件 skip |
| 启动期探测过多 | CLI 变慢 | 工具探测按需 dynamic import；doctor 之外不做全量探测 |
| 远端语义遗漏 | SSH/daemon 行为不一致 | `REMOTE_SUPPORT` 四方一致性单测 |

## 十三、开放问题

1. `recipes.ts` 表驱动是否在 P1 一次性迁移，还是逐能力迁移？建议逐能力迁移，保留 switch 过渡。
2. `rust.bench` 是否迁移到 `BenchmarkResult`？迁移会改变 SDK 返回类型，建议 P2 带 deprecation。
3. 通用 DAP 入口是否纳入本计划？它不绑定语言，但会扩大协议注册面。
4. PHP 长期走 DAP 外部适配器，还是直连 Xdebug DBGp？后者减少外部依赖但实现成本更高。
5. 商业工具导入格式优先级：JFR/JMC、VTune CSV、Blackfire JSON、PerfView `.etl`。
6. macOS 上 Valgrind 的 `darwin` 平台声明是否收紧为“仅检测、不承诺采集”？
7. bcc/bpftrace 是进入能力目录（一级能力）还是保持脚本接口？建议进入目录，便于发现与门禁。