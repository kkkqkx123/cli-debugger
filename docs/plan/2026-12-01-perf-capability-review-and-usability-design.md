# 性能分析能力盘点、直接使用痛点与增强设计方案

日期：2026-12-01
范围：`src/perf/` 能力域、`dap perf` CLI、`Debugger.perf` SDK、daemon / SSH / JMX 通道
关联：`docs/perf/README.md`、`docs/perf/design.md`、`docs/perf/api-design.md`、`docs/perf/integration.md`、`docs/perf/roadmap.md`、`docs/plan/2026-11-30-perf-language-coverage-analysis.md`、`docs/plan/2026-11-30-perf-p1-language-integration-design.md`

## 1. 结论摘要

| 维度 | 结论 |
|------|------|
| 已有能力 | 已形成独立于调试协议的 `perf` 能力域：68 个 `dap perf` 子命令、19 个高层 API（Prober / Profiler / Monitor）、12 个组合 API、36 个解析器、19 个工具封装，覆盖 JVM / Go / Python / JS / Rust / .NET / Ruby / PHP / 原生九类运行时 |
| 已有基础设施 | 统一目标解析（PID / 端口 / 进程名 / endpoint / JMX / 会话）、不落 shell 的命令执行器、超时与输出上限、daemon / SSH 远程执行、JMX / JFR streaming、产物登记、脱敏、开销分级与破坏性双门禁 |
| 直接使用上游工具的痛点 | 目标定位、JDK 版本匹配、权限与容器限制、输出格式碎片化、采样窗口与 STW 风险、产物生命周期、跨工具关联、指标解释、远程执行、基线复现，十类成本都要用户自己承担 |
| 直接使用 `dap perf` 的痛点 | 命令面过大且缺少任务导向入口；`--all` / `--go` / `--python` / `--node` 等参数已声明但未生效；配置与环境变量未接入 CLI；输出以原始 JSON 为主；缺少 doctor / diagnose / watch / 历史存储 / 基线自动选择 / CI 门禁 / 可交付报告 / 故障包 / 结果 schema 版本 |
| 建议方向 | 在保留原子命令的前提下，新增五层能力：L0 `doctor` 预检、L1 `diagnose` 一键诊断、L2 `watch` 连续观测、L3 `runs/compare/trend` 历史与回归、L4 `report/bundle/gate` 交付与门禁；并修正现有 CLI / 配置 / probe / 报告的具体缺口 |
| 优先级 | P0：doctor、probe 修复、统一结果 envelope、HTML 报告、artifacts 管理、退出码契约；P1：diagnose、watch、runs/compare、bundle、gate；P2：交互式时间线、OTel / Pyroscope 导出、符号化流水线、远程路由自动化、daemon 持续采样 |

---

## 2. 现有性能分析功能盘点

### 2.1 分层架构

```text
CLI (dap perf, 68 subcommands)
  └── PerfAnalyzer (SDK: Debugger.perf / createPerfAnalyzer)
        ├── 高层原子 API (19 个 Profiler / Prober)
        ├── 组合 API (checkup / cpuProfile / cpuDiff / heapDiff / memoryProfile /
        │             gcAnalysis / jfrAnalysis / traceAnalysis / lock / io /
        │             hang / baseline)
        ├── ExternalCommandRunner (Local / Daemon / SSH)
        ├── TargetResolver (PID / port / name / endpoint / JMX / session hint)
        ├── PerfTool registry (jps / jmap / jstack / jstat / jcmd / perf / ...)
        ├── Parsers (36 个，统一收敛到 src/perf/types.ts)
        ├── Security (开销等级 / 破坏性双门禁 / 脱敏 / 审计)
        └── Report / Visualize / Continuous (Markdown / JSON / 折叠栈 / speedscope / Pyroscope)
```

能力域与调试协议解耦：性能工具通过操作系统信号、procfs、JDK Attach、HTTP / WS / RMI 与目标交互，不修改 `DebugProtocol` 核心接口。协议客户端只通过可选接口 `PerfCapable.resolvePerfTargetHint()` 提供线索。

### 2.2 运行时与工具矩阵

| 运行时 | 覆盖语言 | 已接入工具链 | 实现状态 |
|--------|---------|-------------|:--------:|
| `jvm` | Java / Kotlin / Scala / Groovy | `jps`、`jmap`（heap / histo / dump）、`jstack`、`jstat`、`jcmd`、`jinfo`、`jattach`、NMT、JFR（本地 `jcmd` + 远程 JMX streaming）、async-profiler（cpu / wall / alloc / lock） | 完整 |
| `go` | Go | pprof（cpu / heap / goroutine / block / mutex，HTTP 端点，支持远程）、runtime/trace、fgprof、`go test -bench` profile | CPU / heap / goroutine / trace 完整；GC 指标仍为占位 |
| `python` | CPython | py-spy（dump / record）、cProfile / pstats、pyinstrument、scalene、line_profiler | CPU 与线程完整；内存需进程内插桩，组合 API 返回 `NotImplemented` |
| `js` | JavaScript / TypeScript（Node.js / V8） | CDP Profiler / HeapProfiler、`--cpu-prof`、`--heap-prof`、`--trace-gc`、诊断报告、`perf_hooks` 事件循环延迟、堆快照信号 | CPU / 堆 / 诊断 / 事件循环完整；GC 需已有日志 |
| `rust` | Rust | pprof-rs HTTP、`cargo flamegraph`、criterion、DHAT | 已接入 provider |
| `dotnet` | .NET / C# / F# | dotnet-trace（speedscope）、dotnet-counters、dotnet-dump + SOS、dotnet-gcdump、dotnet-monitor | 完整 |
| `ruby` | Ruby | rbspy（dump / record）、stackprof、ruby-prof（callgrind）、memory_profiler | 完整 |
| `php` | PHP | phpspy、php-spx、Xdebug（cachegrind）、XHProf / Tideways | 完整 |
| `native` | C / C++ / 其他未识别语言 | `perf`（stat / record / report / top / off-cpu / c2c）、valgrind（memcheck / callgrind / cachegrind / massif / helgrind / drd）、heaptrack、strace / ltrace / bpftrace、gdb stack、符号质量检查、系统资源探针 | 完整（线程转储依赖 gdb，`checkup` 中仍记为降级） |

### 2.3 CLI 命令面

`dap perf` 当前注册 68 个子命令（不含 `perf` 命令组本身）。按用途分组：

| 分组 | 命令 |
|------|------|
| 目标与体检 | `probe`、`checkup`、`baseline` |
| CPU | `cpu`、`cpu-stat`、`off-cpu`、`cpu-diff`、`c2c`（伪共享）、`async-cpu`（JVM） |
| 内存 / 堆 | `memory`、`heap`、`histo`、`dump`、`diff`（堆增长） |
| GC / 运行时 | `gc`、`jfr`、`nmt`、`jinfo`、`system` |
| 线程 / 锁 / 卡顿 | `threads`、`hang`、`lock`、`gdb-stack` |
| 执行轨迹 / IO | `trace`、`io`、`syscalls` |
| Go | `go-cpu`、`go-heap`、`go-goroutine`、`go-trace`、`go-bench` |
| Python | `py-dump`、`py-record`、`py-instrument`、`py-scalene`、`py-line` |
| Node | `node-cpu`、`node-heap`、`node-gc`、`node-report`、`node-loop`、`node-snapshot` |
| Rust | `rust-cpu`、`rust-heap`、`rust-flame`、`rust-bench` |
| .NET | `dotnet-cpu`、`dotnet-heap`、`dotnet-gc`、`dotnet-threads`、`dotnet-counters`、`dotnet-dump` |
| Ruby | `ruby-cpu`、`ruby-dump`、`ruby-memory`、`ruby-instrument` |
| PHP | `php-cpu`、`php-dump`、`php-memory`、`php-xdebug` |
| 原生 / 工具 | `cachegrind`、`helgrind`、`symbol-quality`、`jattach`、`exec` |
| 可视化 / 持续 | `flame`、`speedscope`、`push` |

### 2.4 高层原子 API

| API | 职责 | 关键实现 |
|-----|------|---------|
| `PerfProber` | 目标发现与 `jps` 列表 | `api/prober.ts` |
| `CpuProfiler` | `perf stat` / `perf record` + `perf report` / `perf top` | `api/cpu.ts` |
| `HeapAnalyzer` | `jcmd GC.heap_info` + `VM.flags` + `jstat` / `jmap -histo` / `jmap -dump` | `api/heap.ts` |
| `ThreadDumper` | `jstack` 单次与连续采样 | `api/threads.ts` |
| `GcMonitor` | `jstat -gc` 本地与 jstatd 远程采样 | `api/gc.ts` |
| `JvmProfiler` | JFR、async-profiler、jinfo、NMT、JFR streaming | `api/jvm.ts` |
| `GoProfiler` | Go pprof、goroutine、heap、GC 探测 | `api/go.ts` |
| `GoTraceProfiler` | runtime/trace、fgprof、bench | `api/go-trace.ts` |
| `PythonProfiler` | py-spy、cProfile、pyinstrument、scalene、line_profiler | `api/python.ts` |
| `NodeProfiler` | CDP CPU / 堆、`--trace-gc` 日志 | `api/node.ts` |
| `NodeDiagnostics` | 诊断报告、事件循环延迟、堆快照信号 | `api/node-report.ts` |
| `MemoryAnalyzer` | valgrind massif / heaptrack / gperftools | `api/memory.ts` |
| `NativeProfiler` | cachegrind / helgrind / off-cpu / c2c / gdb / 符号质量 | `api/native.ts` |
| `SyscallTracer` | strace / ltrace / bpftrace | `api/syscall.ts` |
| `SystemProbe` | `/proc`、pidstat、smaps_rollup、cgroup、IO | `api/system.ts` |
| `RustProfiler` / `DotnetProfiler` / `RubyProfiler` / `PhpProfiler` | 四类新运行时的专属能力 | `api/{rust,dotnet,ruby,php}.ts` |

### 2.5 组合 API

| 组合 API | 能力 | 自动分派 |
|---------|------|---------|
| `performanceCheckup` | 进程 + 系统 + 内存 + 线程 + GC + CPU（可选）+ 规则引擎 | JVM / Go / Python / JS 走原生分支，其余走 runtime provider，最后兜底 native |
| `cpuProfile` | 按 runtime 选择采样器，输出 `CpuProfile` + top 热点 | async-profiler / pprof / py-spy / CDP / perf / provider |
| `cpuDiff` | 两次 CPU profile 的符号级对比 | 纯函数，不依赖 runtime |
| `heapDiffAnalysis` | 两次对象直方图对比与增长分析 | JVM / Go / Python / native 分支 |
| `memoryProfile` | 统一内存画像（当前 / 峰值 / 分配点 / 时间线） | provider 优先，其次 JVM / Go / JS / massif |
| `gcAnalysis` | 统一 GC 停顿统计 | jstat / `--trace-gc` / Go 占位 / provider |
| `jfrAnalysis` | JFR 事件聚合（GC / 编译 / 线程 / 异常 / 锁） | 本地 `jcmd` 或远程 JMX streaming |
| `traceAnalysis` | Go runtime/trace 调度与阻塞摘要 | Go trace |
| `lockAnalysis` | 死锁 / 锁竞争 / 竞态 | jstack / async-profiler / perf lock / helgrind / drd |
| `ioProfile` | `/proc/<pid>/io` + strace 汇总 + 系统快照 | 全 runtime |
| `hangAnalysis` | 多次线程栈采样 + 死锁 / 阻塞 / 自旋判定 | JVM / Go / Python |
| `baselineCompare` | 采集 checkup sections 并与基线文件对比 | 全 runtime |

### 2.6 基础设施

| 能力 | 实现 | 现状 |
|------|------|------|
| 目标解析 | `target.ts`：`--pid` / `--port` / `--name` / `--endpoint` / `--jmx` / `--session`，`/proc` 补全 runtime / uid / startTime / jdkHome，PID 复用校验 | 完整 |
| 协议线索 | `capability.ts` + 各协议客户端 `resolvePerfTargetHint()` | 完整 |
| 命令执行 | `runner.ts`：`spawn` 不经 shell、超时、输出上限、进程组终止；`daemon-runner.ts`；`ssh-runner.ts` | 完整 |
| 远程 | 本地 Attach、daemon `perfRun` / `perfResolveTarget` / `perfArtifact`、SSH、JMX / JFR streaming、jstatd、dotnet-monitor | 完整（路由需用户选择） |
| 配置 | `PerfConfigSchema` + `DEBUGGER_PERF_*` 环境变量 + `config/loader.ts` | 已实现，但 CLI 未接入 |
| 安全 | `security.ts`：开销等级、双门禁、参数脱敏、凭据不落日志、审计记录 | 完整，但门禁与实际命令存在不一致 |
| 报告 | `report.ts`：Markdown / JSON、路径与凭据脱敏、degradations | 基础可用，展示能力弱 |
| 可视化 | `visualize.ts`：折叠栈、speedscope、inferno / flamegraph.pl、`pprof -http`、`openPath` | 完整，但 CLI 未串成一键流程 |
| 持续 profiling | `continuous.ts`：folded / pprof 推送 Pyroscope / Grafana Alloy | 完整 |
| 测试 | 17 个 perf 单元测试文件、13 个 perf e2e 场景、daemon perf e2e | 有基础，缺诊断 / 门禁 / 报告类测试 |

### 2.7 数据与产物

- 统一模型集中在 `src/perf/types.ts`：`PerfTarget`、`HeapSummary`、`HistogramResult`、`ThreadDump`、`GcStats`、`CpuProfile`、`OffCpuProfile`、`LockProfile`、`IoProfile`、`JfrSummary`、`TraceSummary`、`MemoryProfile`、`CallProfile`、`SyscallSummary`、`Finding`、`Degradation`、`CheckupReport` 等。
- 采样类工具统一产出 `foldedStacks`，作为火焰图 / speedscope / Pyroscope 的通用中间格式。
- 产物（`.hprof`、`.jfr`、`perf.data`、`.pprof`、`.cpuprofile`、`.speedscope.json`、trace 文件）以路径登记，默认失败时清理，`keepArtifacts` 控制保留。

### 2.8 成熟度与已知缺口

| 维度 | 成熟度 | 具体缺口 |
|------|:------:|---------|
| 工具广度 | 高 | 九类运行时均有主路径，长尾语言仍回落 native |
| 跨语言统一模型 | 中高 | Go GC 指标占位；Go heap 的 bytes / count 为 0；Python 内存未实现 |
| 目标与执行 | 高 | 远程路由、daemon / SSH 选择依赖用户经验 |
| CLI 易用性 | 中低 | 命令过多、参数不一致、缺少任务导向入口与预检 |
| 报告与交付 | 低 | Markdown 直接截断 JSON，无 HTML / 时间线 / 故障包 |
| 历史与对比 | 低 | 仅支持手工传入两个文件；无运行记录、标签、趋势 |
| 自动化与门禁 | 缺失 | 无 CI 回归阈值、无稳定退出码契约 |
| 配置一致性 | 中 | `PerfConfigSchema` 与 `DEBUGGER_PERF_*` 已实现，但 CLI 不读取 |
| 可观测性 | 低 | 无进度、无 live 指标流、无 `--watch` |
| 测试 | 中 | 有 e2e，但缺诊断编排、存储、门禁、报告渲染测试 |

---

## 3. 直接使用的主要不足与操作复杂度

“直接使用”包含两层含义：一是直接使用 `jmap` / `jstack` / `perf` / `py-spy` / pprof 等上游工具；二是直接使用本项目的单条 `dap perf` 命令而不借助工作流。两者都需要用户承担大量隐性成本。

### 3.1 直接使用上游性能工具

| 编号 | 问题 | 具体表现 | 用户实际成本 |
|------|------|---------|-------------|
| RAW-01 | 目标定位困难 | 调试端口不等于目标 PID（Delve / debugpy / js-debug 端口属于适配器）；容器内 PID 与宿主机不同；同名进程需要人工挑选 | 需要 `lsof` / `ss` / `jps` / `ps` / `/proc` 多轮排查，容易分析错进程 |
| RAW-02 | 工具链版本匹配 | `jmap` / `jstack` / `jstat` 必须与目标 JVM 主版本匹配；目标可能使用自定义 JDK / JRE；`JAVA_HOME` 与 PATH 不一致 | Attach 失败时只得到晦涩错误，需要手工切换 JDK |
| RAW-03 | 权限与内核限制 | `perf_event_paranoid`、`CAP_PERFMON`、`ptrace_scope`、`CAP_SYS_PTRACE`、容器 `SYS_PTRACE`、PID namespace、JDK Attach 同用户限制 | 每个环境都要单独排查，生产环境经常“工具存在但不可用” |
| RAW-04 | 输出格式碎片化 | `jstack` 文本、`jstat` 列式、`jmap -histo` 文本、`perf report` 文本、pprof protobuf、`.cpuprofile` JSON、JFR 二进制、speedscope JSON、cachegrind 文本 | 需要为每种工具单独写解析与归一，跨语言结果无法直接比较 |
| RAW-05 | 采样窗口与停顿风险 | `perf record` / `py-spy record` 需要人工控制时长；`jmap -dump`、`-histo:live`、`jcmd GC.heap_dump`、`gcore`、`dotnet-dump` 可能 STW；生产环境没有统一的开销提示 | 容易采样过久或触发停顿，影响线上业务 |
| RAW-06 | 产物生命周期 | `.hprof` / `.jfr` / `perf.data` / `.pprof` 体积大；临时文件散落；失败后残留；磁盘可能被占满 | 需要手工清理、迁移、压缩与权限管理 |
| RAW-07 | 跨工具关联困难 | CPU 高、GC 频繁、RSS 增长、线程阻塞、IO 等待往往同时出现；工具各自输出，时间窗口不一致 | 需要人工把多份报告按时间对齐，难以形成结论 |
| RAW-08 | 指标解释与阈值 | 多高的 GC 占比算异常？多少 blocked 线程算热点？符号缺失多少算不可用？不同应用基线不同 | 依赖专家经验，团队内难以复用 |
| RAW-09 | 远程与容器 | Attach 类工具只能操作本机进程；远程 JVM 需要 JMX / jstatd；容器需要 jattach 或共享 namespace；Go / Node 走 HTTP / WS 反而天然远程 | 需要判断“在哪台机器、用哪条通道、执行哪个工具” |
| RAW-10 | 复现与基线 | 两次采样之间缺少稳定的运行标识、目标元数据、工具版本、参数记录 | 回归对比不可复现，无法判断“变慢了多少” |

### 3.2 直接使用 `dap perf` 单条命令

| 编号 | 问题 | 现状证据 | 影响 |
|------|------|---------|------|
| CLI-01 | 命令面过大，缺少任务导向入口 | 68 个子命令，用户需要先知道“CPU 高该用 cpu 还是 async-cpu，还是 jfr / off-cpu / flame” | 学习成本高，新用户容易选错工具 |
| CLI-02 | 参数已声明但未生效 | `probe` 的 `--all` / `--go` / `--python` / `--node` 已注册，但 action 只处理 `--jvm` 或单目标解析（`src/cli/perf.ts` 的 probe action） | 用户以为能列出所有运行时进程，实际只列 JVM |
| CLI-03 | 配置与环境变量未接入 CLI | `config/loader.ts` 已支持 `PerfConfigSchema` 与 `DEBUGGER_PERF_*`，但 `registerPerfCommands` 的 `createAnalyzer` 只读取少量命令行选项 | 配置文件里的 `toolPaths` / `jdkHome` / `timeout` / `allowDestructive` / `outputDir` 对 `dap perf` 不生效 |
| CLI-04 | 通用参数并非通用 | `targetFlags()` 给所有命令都加了 `--output-file` / `--format`，但多数 action 不读取；`--format markdown` 只在少数命令生效 | 参数“存在但不工作”，行为不可预期 |
| CLI-05 | 输出以原始 JSON 为主 | `emitResult` 对非字符串结果直接 `JSON.stringify`；`checkup --format markdown` 也只是把每个 section 的 JSON 截断到 4000 字符 | 不适合直接给团队 / 领导看，无法作为交付物 |
| CLI-06 | 缺少预检与能力矩阵 | `checkPerfCapability`、`go.detect`、各 tool 的 `check()` 分散存在；没有统一 `doctor` 命令 | 用户先执行一次真实采样才知道权限 / 端点 / 版本是否可用 |
| CLI-07 | 缺少连续观测 | `GcMonitor` 有 `onSample`，`JvmProfiler` 有 JFR streaming handle，但 CLI 没有 `--watch` / 时间线 / 告警 | 只能拿到单次快照，难以观察“内存持续增长”“GC 逐渐恶化” |
| CLI-08 | 缺少历史与基线管理 | `cpu-diff` 必须手工传两个文件；`baseline` 需要手工记住文件路径；没有 run id / 标签 / 趋势 | 回归对比不可持续，无法回答“最近 10 次发布是否变慢” |
| CLI-09 | 缺少 CI 门禁契约 | 没有 `gate` 类命令，退出码只区分少数错误类别，未定义“指标超阈值”退出码 | 无法在流水线中稳定阻断性能回归 |
| CLI-10 | 产物管理能力弱 | 只有内部 `pullArtifact`；没有 `artifacts list / pull / clean`；`keepArtifacts` 是全局开关 | 远程 / 容器场景产物拿不出来，本地磁盘也难清理 |
| CLI-11 | 远程路由需要用户决策 | 需要用户自己判断用 `--jmx`、`jstatd`、`--remote ssh://`、`--endpoint` 还是 daemon | 选错通道会得到“不可用”而不是“建议改用 X” |
| CLI-12 | 结果缺少 schema 版本 | 各命令直接输出各自的 `types.ts` 对象，没有统一 envelope / schemaVersion | 下游脚本与报告容易因字段变化而失效 |
| CLI-13 | 部分语言能力空洞 | Go GC 返回占位 0 并附 `GC_METRICS_PARTIAL`；Go heap 的 bytes / count 为 0；Python `memoryProfile` 抛 `NotImplemented`；`checkup` 的 native 线程段直接记降级 | 结果“成功但无信息”，容易误导 |
| CLI-14 | 退出码与错误分类不完整 | `exitCodeFor` 只映射 `tool_not_found` / `permission_denied` / `invalid_target` / `jmx_*` 等少数码，`not_implemented` / `command_failed` 均为 1 | 自动化难以区分“环境问题、目标问题、工具问题、指标不达标” |
| CLI-15 | 帮助信息缺少场景指引 | `--help` 是命令清单，没有“CPU 高 / 内存泄漏 / 卡死 / GC 停顿 / IO 慢”的决策树 | 用户需要先读大量文档 |

### 3.3 分语言的具体复杂度

| 运行时 | 直接使用的主要难点 | 当前项目仍未完全消除的部分 |
|--------|-------------------|---------------------------|
| JVM | JDK 版本匹配、Attach 权限、`jmap -dump` / `-histo:live` 停顿、JFR 与 async-profiler 的选择、远程只能 JMX / jstatd | 远程路由需手工选择；`checkup` 中 JFR / async-profiler 缺失时只记降级；缺少统一的“JVM 诊断建议” |
| Go | 必须先开启 `net/http/pprof`；端口发现；heap 的 inuse / alloc 语义；GC 指标需 runtime/metrics | GC 占位；heap 字节数为 0；无自动端点探测 + 修复指引（仅有 detect） |
| Python | py-spy 需要 ptrace；容器内常不可用；内存需要代码内 tracemalloc；cProfile 需要包装启动 | `memoryProfile` 直接 `NotImplemented`；无 attach / 包装自动选择建议 |
| JS / Node | 需要 `--inspect` 或启动参数；CDP 端口；GC 需要日志；堆快照体积大 | GC 依赖离线日志；无事件循环时间线；堆快照未做聚类 / 泄漏判定 |
| Rust | 无法从进程名可靠识别；pprof-rs 需目标主动暴露端点；符号依赖 debug info | 需要显式 `--runtime rust` 或端点；无自动化端点探测修复指引 |
| .NET | 诊断 socket 权限；dotnet-trace / dump 工具需安装；容器需共享 `/tmp` 或 `DOTNET_DiagnosticPorts` | 远程 / 容器路由需手工判断；dump 类操作缺少耗时与磁盘预估 |
| Ruby | rbspy 需要 ptrace；stackprof / ruby-prof 需包装启动 | ptrace 失败只给通用建议；无“attach 不可用时自动改用包装”的提示 |
| PHP | FPM master 与 worker 选择；phpspy 需要 ptrace；Xdebug 开销高；SPX / XHProf 扩展需预装 | FPM 多 worker 需手工指定 PID；Xdebug 未开启时修复步骤分散 |
| native | `perf` 权限、符号缺失、valgrind 需包装启动、容器内 eBPF / perf 常不可用 | 符号质量只报告比例，未自动触发 `addr2line` / `debuginfod`；无“改用 sample / wpr”的平台建议 |

---

## 4. 应该补充的功能设计

### 4.1 目标与原则

**目标**

1. 把“选择工具、检查权限、采集、解析、关联、解释、导出”收敛为可复用的工作流，而不是 68 个原子命令。
2. 对同一运行时保持现有原子命令不变，新增任务导向入口；原子命令继续作为高级能力。
3. 所有新能力默认安全：低开销、可取消、有超时、有输出上限、有脱敏、有降级说明。
4. 所有结果可被机器消费：统一 envelope、schemaVersion、稳定退出码。
5. 所有结论可被团队复用：运行记录、标签、基线、趋势、HTML 报告、故障包。

**非目标**

1. 不重写现有工具封装与解析器。
2. 不引入第二套数据模型；新模型只做增量扩展。
3. 不做云端 APM / 全量系统监控；持续 profiling 仍复用 Pyroscope / Alloy。
4. 不自动提权、不自动 `sudo`、不自动下载商业工具。

### 4.2 功能地图

```text
L0 预检      dap perf doctor / capabilities
             └── 环境、工具、权限、端点、版本、配置来源、修复建议

L1 诊断      dap perf diagnose --scenario auto|cpu|memory|gc|hang|io|startup
             └── 目标解析 -> 预检 -> 低成本信号 -> 运行时信号 -> 规则 -> 结论 -> 下一步

L2 观测      dap perf watch --signals cpu,rss,threads,gc --interval 1s
             └── 实时时间线、阈值告警、NDJSON / 表格输出、可保存为 run

L3 历史      dap perf runs list|show|diff / compare / trend
             └── run id、标签、基线自动选择、趋势、回归定位

L4 交付      dap perf report <run> --html|--open
             dap perf bundle <run> --out incident.tar.gz
             dap perf gate --baseline <run> --fail-on warning
             └── 可交付报告、故障包、CI 门禁、稳定退出码
```

### 4.3 F1：`dap perf doctor`（能力预检与修复建议）

**目的**：在真正采样前回答“这个目标能不能分析、用什么工具、缺什么、怎么修”。

**命令**

```bash
dap perf doctor --pid 3421
dap perf doctor --endpoint http://127.0.0.1:6060/debug/pprof/ --runtime go
dap perf doctor --jmx service:jmx:rmi:///jndi/rmi://host:9999/jmxrmi
dap perf doctor --pid 3421 --json
```

**检查项**

| 检查 | 内容 |
|------|------|
| 目标 | PID 是否存在、startTime 是否稳定、runtime 识别、容器 ID、uid |
| 工具 | 按 runtime 解析所需工具路径；校验可执行；记录版本 |
| 权限 | `perf_event_paranoid`、`CAP_PERFMON`、`ptrace_scope`、`CAP_SYS_PTRACE`、容器 `SYS_PTRACE`、同用户 Attach |
| 端点 | pprof / CDP / JMX / jstatd / dotnet-monitor 的 TCP 与协议探活 |
| 版本 | JDK 主版本与 `jdkHome` 是否匹配；Node / .NET / Ruby / PHP 最低版本 |
| 配置 | `toolPaths`、`jdkHome`、`timeout`、`outputDir` 的来源（flag / env / config / default）与最终值 |
| 产物 | `outputDir` 是否可写；磁盘剩余空间是否满足 dump 预估 |
| 远程 | daemon / SSH / JMX 通道可达性；给出推荐通道 |

**输出模型**

```ts
export interface ToolCapability {
  name: string;
  available: boolean;
  path?: string;
  version?: string;
  overhead: PerfOverhead;
  reason?: string;
  suggestions: string[];
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
}

export interface CapabilityReport {
  schemaVersion: number;
  target: PerfTarget;
  platform: NodeJS.Platform;
  tools: ToolCapability[];
  recommendedChannel: "local" | "daemon" | "ssh" | "jmx" | "pprof" | "cdp" | "dotnet-monitor";
  fixes: Array<{ severity: "info" | "warning" | "blocker"; message: string; command?: string }>;
}
```

**验收**

- 对可用目标：所有必需工具为 `available=true`，输出推荐通道。
- 对缺权限目标：明确给出 `perf_event_paranoid` / `ptrace_scope` / `CAP_*` 修复命令。
- 不停留于“失败”，必须给出至少一条可执行建议。
- 不执行任何采样命令，不产生副作用。

### 4.4 F2：`dap perf diagnose`（一键诊断编排）

**目的**：把“我怀疑 CPU 高 / 内存泄漏 / 卡死 / GC 抖动 / IO 慢”变成一条命令，自动选择工具、采集多信号、给出结论与下一步。

**命令**

```bash
dap perf diagnose --pid 3421
dap perf diagnose --pid 3421 --scenario memory-leak --duration 30s
dap perf diagnose --pid 3421 --scenario auto --json --save --tag release-1.2
dap perf diagnose --session sess_abc --scenario hang
dap perf diagnose --endpoint http://host:6060/debug/pprof/ --scenario cpu-high
```

**场景与信号**

| 场景 | 首轮信号（低成本） | 深入信号（按需） | 主要工具 |
|------|-------------------|-----------------|---------|
| `cpu-high` | 进程 CPU、线程数、top 线程 | CPU profile、off-CPU、锁竞争 | perf / async-profiler / pprof / CDP / py-spy |
| `memory-leak` | RSS / PSS 时间线、堆使用率 | 对象直方图 diff、堆快照、GC | jmap / pprof / CDP / gcdump / massif |
| `gc-pause` | GC 计数与停顿、heap 使用 | JFR、GC 日志、堆直方图 | jstat / JFR / `--trace-gc` / dotnet-counters |
| `hang` | 线程 / goroutine 栈序列 | off-CPU、锁、死锁检测 | jstack / pprof goroutine / py-spy / async-profiler wall |
| `io-slow` | `/proc/<pid>/io`、系统负载 | syscall 汇总、文件热点 | SystemProbe / strace / bpftrace |
| `startup` | 启动窗口 CPU 与耗时 | CPU profile、类加载、GC | perf / async-profiler / JFR / pprof |
| `auto` | `doctor` + 低成本信号 | 按规则命中的最高风险项继续采集 | 全部 |

**编排流程**

```text
resolveTarget
  -> doctor（工具 / 权限 / 端点 / 配置）
  -> 采样低成本信号（1-5s：process / system / gc 快照）
  -> 规则评分（severity + confidence）
  -> 选择最高风险能力，执行 1-2 个深采样（受时间预算限制）
  -> 统一时间线 + 交叉关联
  -> 结论（verdict）+ 证据（evidence）+ 下一步命令
  -> 可选持久化 run + 渲染 text / json / html
```

**结论与下一步**

```ts
export interface DiagnoseReport {
  schemaVersion: number;
  runId: string;
  target: PerfTarget;
  scenario: string;
  startedAt: string;
  durationMs: number;
  timeline: TimelinePoint[];
  findings: Finding[];
  verdict: {
    kind: "cpu-bound" | "memory-growth" | "gc-pressure" | "lock-contention" |
          "io-wait" | "deadlock" | "healthy" | "unknown";
    confidence: number;
    summary: string;
  };
  nextActions: Array<{ reason: string; command: string; destructive: boolean }>;
  degradations: Degradation[];
  artifacts: PerfArtifact[];
}
```

`Finding` 增量扩展（保持可选，兼容旧结果）：

```ts
export interface Finding {
  severity: "info" | "warning" | "critical";
  code: string;
  message: string;
  detail?: string;
  evidence?: Record<string, number | string>;
  nextActions?: Array<{ reason: string; command: string }>;
}
```

**规则到动作的映射（示例）**

| Finding | 推荐下一步 |
|---------|-----------|
| `HEAP_USED_HIGH` | `dap perf diff --pid <pid> --interval 10000`；必要时 `histo --live --yes --allow-destructive` |
| `GC_PAUSE_PERCENT_HIGH` | `dap perf gc --pid <pid> --interval 1000 --duration 15000`；JVM 再跑 `jfr` |
| `THREAD_DEADLOCK` | `dap perf threads --pid <pid>`；必要时 `lock --tool auto` |
| `CPU_SYMBOL_POOR` | `dap perf symbol-quality --pid <pid>`；提示 `-g` / `debuginfod` |
| `LOCK_CONTENTION` | `dap perf lock --pid <pid> --duration 10000` |
| `OFFCPU_HIGH` | `dap perf off-cpu --pid <pid> --duration 10000` |
| `MEMORY_GROWTH_FAST` | `dap perf memory --pid <pid>` + `diff` 复核 |

**验收**

- `--scenario auto` 对 JVM / Go / Python / Node 至少各产出一个 verdict 与 1 条 nextAction。
- 在工具缺失 / 无权限时返回 `degradations`，但低成本信号仍应成功。
- 深采样受总时长预算约束，默认不超过 30s；`--duration` 可覆盖。
- 所有 nextAction 命令可直接复制执行，不含未替换的占位符。

### 4.5 F3：`dap perf watch`（连续观测与告警）

**目的**：观察趋势而不是单点，解决“内存持续增长”“GC 逐渐恶化”“线程数缓慢上升”等问题。

**命令**

```bash
dap perf watch --pid 3421 --signals cpu,rss,threads,gc --interval 1s --duration 5m
dap perf watch --pid 3421 --signals rss --alert rss>2GB --json-lines
dap perf watch --pid 3421 --duration 1m --record --tag canary
```

**数据模型**

```ts
export interface TimelinePoint {
  t: number;
  cpuPercent?: number;
  rssBytes?: number;
  pssBytes?: number;
  threadCount?: number;
  gcPauseMs?: number;
  gcCount?: number;
  ioReadBytes?: number;
  ioWriteBytes?: number;
  note?: string;
}
```

**设计要点**

- 复用 `SystemProbe.snapshot()`、`GcMonitor.sampleOnce()`、`ThreadDumper` 的能力，不新增采样器。
- 输出支持 `text`（表格刷新）、`json-lines`（NDJSON，适合管道）、`json`（结束时整体输出）。
- 告警表达式只支持安全子集：`<metric> <op> <number><unit>`，例如 `rss>2GB`、`gcPause>500ms`。
- `--record` 结束时写入 run store，并附带时间线与 findings。
- 默认总时长 60s、最小间隔 500ms、最大采样点数 10000，防止资源滥用。

**验收**

- 5 分钟 watch 不泄漏子进程；Ctrl-C 后进程组被终止。
- `--json-lines` 每行可独立解析。
- 触发告警时退出码与 `--fail-on` 一致。

### 4.6 F4：`dap perf runs / compare / trend`（历史与回归）

**目的**：让每次诊断 / 采样都有稳定身份，支持基线自动选择、跨运行对比与趋势。

**命令**

```bash
dap perf runs list --pid 3421 --last 20
dap perf runs show <run-id>
dap perf compare <run-id-a> <run-id-b> --metrics cpu,memory,gc,system
dap perf compare latest~1 latest --json
dap perf trend --pid 3421 --metric rss --last 20
dap perf runs rm --older-than 30d
```

**存储布局**

```text
<storageDir>/
├── runs/
│   └── <runId>/
│       ├── meta.json        # target / scenario / tags / tool versions / command line
│       ├── report.json      # DiagnoseReport / CheckupReport / CpuProfile ...
│       ├── report.html      # 可选
│       ├── timeline.jsonl   # 可选
│       └── artifacts/       # 可选，大文件可仅存路径引用
└── index.json               # 轻量索引：runId / time / pid / runtime / scenario / tag / verdict
```

**对比能力**

| 指标 | 对比内容 |
|------|---------|
| CPU | 热点符号增删、百分比变化、总样本变化 |
| 内存 | RSS / PSS 变化、对象类增长、峰值变化 |
| GC | 次数、总停顿、最大停顿、停顿占比 |
| 系统 | CPU、线程数、IO 字节、cgroup 内存 |

**验收**

- `compare` 支持 run id、文件路径、`latest` / `latest~N` 三种输入。
- `trend` 在至少 3 个 run 时输出趋势方向与变化率。
- 旧 run 缺某指标时明确标记 `unavailable`，不输出 0 冒充。
- 存储目录不可写时降级为仅内存，不阻断采样。

### 4.7 F5：`report / bundle / gate`（交付与门禁）

**F5.1 HTML 报告**

```bash
dap perf report <run-id> --html --out report.html --open
dap perf diagnose --pid 3421 --html --out report.html
```

报告内容：

- 顶部摘要卡片：目标、runtime、场景、结论、置信度、耗时、工具。
- Findings 按 severity 排序，展示 evidence 与 nextAction。
- 时间线：CPU / RSS / 线程数 / GC 停顿的 SVG 折线（无外部 CDN）。
- 热点表：CPU top、内存 top、GC 统计、线程状态分布。
- Degradations：缺什么、为什么、怎么修。
- 产物链接与命令记录（已脱敏）。
- 原始 JSON 折叠区，完整保留，不做截断。

**F5.2 故障包**

```bash
dap perf bundle <run-id> --out incident-3421.tar.gz --include-artifacts --redact
```

目录结构：

```text
incident-3421/
├── README.md            # 摘要、复现命令、环境
├── meta.json            # 目标、工具版本、命令、时间
├── report.json
├── report.html
├── timeline.jsonl
├── artifacts/           # 可选
└── manifest.json        # 文件清单、哈希、脱敏规则
```

**F5.3 CI 门禁**

```bash
dap perf gate \
  --baseline runs/2026-11-30-release \
  --current latest \
  --max-cpu-regression 10% \
  --max-rss-regression 20MB \
  --max-gc-pause-regression 50ms \
  --fail-on warning
```

```ts
export interface GateResult {
  pass: boolean;
  baselineRunId: string;
  currentRunId: string;
  metrics: Array<{
    name: string;
    baseline: number;
    current: number;
    delta: number;
    threshold: number;
    unit: string;
    violated: boolean;
  }>;
  violations: Finding[];
}
```

**退出码契约（新增命令与改造后的原子命令共用）**

| 退出码 | 含义 |
|:------:|------|
| 0 | 成功 / 门禁通过 |
| 1 | 通用失败 |
| 2 | 目标无效（PID / 端口 / 端点不可解析） |
| 3 | 工具不可用 / 平台不支持 |
| 4 | 权限不足 / 需要确认 / 破坏性操作被拒绝 |
| 5 | 门禁不通过（指标回归） |
| 6 | 部分成功（有 degradations 且 `--fail-on degradation`） |
| 130 | 用户取消 |

**验收**

- HTML 报告单文件可离线打开，无外部请求。
- bundle 中不得出现密码、token、JMX 凭据、绝对 home 路径。
- `gate` 在阈值内返回 0，超阈值返回 5，并输出可读 violations。
- 报告与 bundle 的命令记录均经过 `sanitizeArgs` 与 `redactValue`。

### 4.8 F6：基础设施修正（P0 必须先做）

| 修正项 | 现状 | 方案 |
|--------|------|------|
| `probe --all` | 已声明未实现 | 列出所有可发现进程，标注 runtime、候选工具、可分析性；`--go` / `--python` / `--node` 过滤生效 |
| CLI 配置接入 | 仅命令行选项 | `registerPerfCommands` 接收已加载的 `AppConfig`，按 `flag > env > config > default` 合并；`createAnalyzer` 传入完整 `PerfConfig` |
| 通用参数生效 | `--output-file` / `--format` 多数命令忽略 | 抽统一 `emitPerfResult(result, options, context)`：统一保存、格式、脱敏、退出码 |
| 时间单位 | 各命令 `--duration` 默认值不同，单位仅毫秒 | 统一支持 `500ms` / `5s` / `2m`，并保留纯数字按毫秒解析 |
| 退出码 | 覆盖不全 | 采用 4.7 的退出码契约，`exitCodeFor` 集中映射 |
| 结果 schema | 无版本 | 新增 `schemaVersion` envelope；新命令默认启用，旧命令通过 `--envelope` 可选启用 |
| 报告截断 | Markdown 每节截断 4000 字符且无标记 | 移除静默截断；HTML / JSON 完整输出，Markdown 用折叠代码块 |
| 门禁一致性 | `jmap` 标注 high，但非 live 的 `histo` 不要求确认 | 明确“只读 high”与“停顿 high”的区别；`checkup` 触发的 jmap 只读操作在 doctor 中提示开销 |
| 产物管理 | 无 CLI | 新增 `dap perf artifacts list/pull/clean`，复用 daemon `perfArtifact` |
| 符号化 | 仅 `symbol-quality` 报告比例 | 新增可选 `--symbolize`，在 native 采样后调用 `addr2line` / `eu-stack` / `debuginfod`，失败降级并记录建议 |

### 4.9 统一 CLI 信息架构

建议 `dap perf --help` 按任务分组，而不是按 68 条命令平铺：

```text
Performance analysis

Getting started:
  doctor                 Check tools, permissions, endpoints and config
  probe                  Discover processes and targets
  diagnose               One-shot triage (cpu/memory/gc/hang/io/startup)
  watch                  Continuous sampling with alerts

History and delivery:
  runs                   List, show and clean stored runs
  compare                Diff two runs or profiles
  trend                  Show metric trends across runs
  report                 Render a run to HTML / Markdown / JSON
  bundle                 Export an incident bundle
  gate                   Enforce regression thresholds in CI

Advanced (atomic commands):
  cpu, cpu-stat, off-cpu, cpu-diff, flame, speedscope, ...
  heap, histo, dump, threads, gc, jfr, lock, io, system, ...
  go-*, py-*, node-*, rust-*, dotnet-*, ruby-*, php-*, native-*
```

保留所有现有命令，避免破坏兼容；新增任务导向入口作为默认推荐路径。

### 4.10 数据模型增量

保持 `src/perf/types.ts` 现有字段不变，新增以下可选类型：

```ts
export const PERF_SCHEMA_VERSION = 1;

export interface PerfResultEnvelope<T> {
  schemaVersion: number;
  kind: string;
  runId: string;
  createdAt: string;
  target: PerfTarget;
  result: T;
  degradations: Degradation[];
}

export interface RunRecord {
  id: string;
  createdAt: string;
  target: PerfTarget;
  scenario: string;
  tags: string[];
  verdict?: DiagnoseReport["verdict"];
  reportPath: string;
  artifacts: PerfArtifact[];
  toolVersions: Record<string, string>;
  schemaVersion: number;
}

export interface TrendPoint {
  runId: string;
  createdAt: string;
  value: number;
}

export interface TrendResult {
  metric: string;
  points: TrendPoint[];
  direction: "up" | "down" | "flat" | "unknown";
  changeRate: number;
}
```

### 4.11 模块与集成点

新增目录：

```text
src/perf/
├── diagnostics/
│   ├── doctor.ts          # CapabilityReport
│   ├── diagnose.ts        # DiagnoseReport 编排
│   ├── scenarios.ts       # 场景定义与信号优先级
│   └── actions.ts         # Finding -> nextAction 映射
├── store/
│   ├── index.ts           # run 索引、读写、清理
│   └── timeline.ts        # 时间线聚合
├── report/
│   ├── html.ts            # 单文件 HTML 渲染
│   └── bundle.ts          # 故障包导出
├── gate.ts                # GateResult 与阈值判断
├── schema.ts              # schemaVersion / envelope
├── artifacts.ts           # 产物 list / pull / clean
└── watch.ts               # 连续采样与告警
```

修改点：

| 文件 | 修改 |
|------|------|
| `src/cli/perf.ts` | 注册 `doctor` / `diagnose` / `watch` / `runs` / `compare` / `trend` / `report` / `bundle` / `gate` / `artifacts`；修正 `probe`；统一 `emitPerfResult` |
| `src/cli/index.ts` | 将加载后的 `AppConfig` 传给 `registerPerfCommands` |
| `src/perf/api/analyzer.ts` | 暴露 `diagnostics` / `store` / `gate` 子门面，保持现有 `compose` 不变 |
| `src/perf/compose/checkup.ts` | 复用 `diagnose` 的场景编排，保留旧签名 |
| `src/perf/report.ts` | 移除 4000 字符静默截断；新增 `toHtml` 入口或委托 `report/html.ts` |
| `src/perf/types.ts` | 增量新增类型，不改旧字段 |
| `src/types/config.ts` | `PerfConfigSchema` 增加 `storageDir`、`defaultScenario`、`timelineInterval`、`gate`、`report` |
| `src/config/loader.ts` | 增加对应 `DEBUGGER_PERF_*` 映射 |
| `src/daemon/server.ts` | 若需远程 watch，新增 `perfWatch` 或复用 `perfRun` 的流式扩展（P2） |
| `package.json` | 默认不新增依赖；HTML / 时间线用原生字符串与 SVG |

### 4.12 安全、兼容与降级

- **破坏性**：`diagnose` / `watch` 默认不执行 `dump`、`-histo:live`、`gcore`、`dotnet-dump`；仅在用户显式 `--allow-destructive --yes` 且场景明确要求时执行。
- **开销**：`doctor` 零采样；`diagnose` 默认总预算 30s；`watch` 默认 60s，最大采样点 10000；连续采样超过 10 分钟需显式确认。
- **凭据**：JMX / dotnet-monitor 凭据只从参数或环境读取，不进入报告 / bundle / 日志；复用 `assertNoCredentialLeak`。
- **路径**：报告与 bundle 默认脱敏 home、用户名、URL 中的 password / token。
- **兼容**：现有 68 个命令的输出保持不变；新能力使用 `--envelope` 或新命令；旧 JSON 消费者不受影响。
- **降级**：任一新能力失败时必须回退到“采集成功的部分 + degradations + 建议”，不能整体失败；无 store 目录时仅内存运行。

---

## 5. 分阶段实施计划

### 5.1 P0：可用性与契约（先修“直接使用”的硬伤）

| 任务 | 交付物 | 验收 |
|------|--------|------|
| CLI 接入完整 `PerfConfig` | `src/cli/index.ts`、`src/cli/perf.ts` | `config` / `DEBUGGER_PERF_*` 中的 `toolPaths`、`jdkHome`、`timeout`、`outputDir`、`allowDestructive` 对 `dap perf` 生效 |
| 修复 `probe` | `--all`、`--go`、`--python`、`--node`、`--runtime` | 能列出非 JVM 目标；未知目标标记 runtime 与候选工具 |
| 统一结果输出 | `emitPerfResult` + `PerfResultEnvelope` | `--json` / `--output-file` / `--format` 对所有命令一致；`--format html` 在 P1 前返回明确未实现而非静默忽略 |
| 退出码契约 | `exitCodeFor` + 文档 | 目标 / 工具 / 权限 / 门禁 / 部分成功可区分 |
| `doctor` | `src/perf/diagnostics/doctor.ts` + CLI | 零采样输出工具、权限、端点、配置来源与修复建议 |
| HTML 报告基础版 | `src/perf/report/html.ts` | 单文件、无外部依赖、完整 JSON、findings、degradations |
| 产物管理 | `src/perf/artifacts.ts` + CLI | 本地 list / clean 可用；远程 pull 复用 `perfArtifact` |
| 报告截断修复 | `src/perf/report.ts` | Markdown 不再静默丢失数据 |

### 5.2 P1：诊断与回归工作流

| 任务 | 交付物 | 验收 |
|------|--------|------|
| `diagnose` 编排 | `diagnostics/diagnose.ts`、`scenarios.ts`、`actions.ts` | `auto` 与 6 个场景可运行；输出 verdict、evidence、nextActions |
| `watch` | `src/perf/watch.ts` + CLI | text / json-lines / json 输出；告警与退出码；Ctrl-C 清理进程组 |
| run store | `src/perf/store/index.ts` | run id、标签、索引、清理；`--save` 写入 |
| `compare` / `trend` | `src/perf/store/*` + CLI | 支持 run / 文件 / latest；趋势输出方向与变化率 |
| `bundle` | `src/perf/report/bundle.ts` | 目录 / tar 两种输出；脱敏与 manifest |
| `gate` | `src/perf/gate.ts` | 阈值判断、violations、退出码 5 |
| `diagnose --html` | HTML 时间线与热点表 | 报告可直接分享与归档 |

### 5.3 P2：深化与自动化

| 任务 | 交付物 | 验收 |
|------|--------|------|
| 交互式时间线 / TUI | 可选 `watch --tui` 或 HTML 交互 | 不影响非交互环境 |
| OTel / Pyroscope 导出 | 扩展 `continuous.ts` | 一次诊断可推送指标与 profile |
| 符号化流水线 | `--symbolize` + `addr2line` / `debuginfod` | 符号缺失比例下降；失败降级 |
| 远程路由自动化 | doctor 推荐 + 自动 runner 选择 | 用户只给目标，自动选择 local / daemon / ssh / jmx |
| daemon 持续采样 | `perfWatch` 或流式 `perfRun` | 长采样在目标主机执行，结果流式回传 |
| 跨语言趋势 | run store 统一指标 | JVM / Go / Python / Node / native 同一趋势视图 |

---

## 6. 测试策略

### 6.1 单元测试

| 模块 | 方式 |
|------|------|
| `diagnostics/scenarios.ts` | 场景到信号的映射、优先级、预算裁剪 |
| `diagnostics/actions.ts` | 每个 Finding code 都有 nextAction；命令占位符替换正确 |
| `diagnostics/doctor.ts` | 工具 / 权限 / 端点检查用 mock fs 与 mock runner |
| `store/index.ts` | run 写入、索引、latest / latest~N、清理、只读目录降级 |
| `gate.ts` | 阈值边界、单位换算（%、MB、ms）、退出码 |
| `report/html.ts` | HTML 转义、无外部链接、完整 JSON 保留 |
| `report/bundle.ts` | 脱敏、manifest 哈希、凭据不泄漏 |
| `watch.ts` | 采样点上限、告警表达式、取消清理 |
| `schema.ts` | envelope 兼容旧结果 |

### 6.2 集成测试

复用 `tests/e2e/fixtures/{java,go,python,js}` 与 `tests/e2e/scenarios/perf/*`：

```text
tests/e2e/scenarios/perf/
├── doctor.test.ts          # 目标可用 / 工具缺失 / 权限不足
├── diagnose.test.ts        # auto / cpu / memory / hang 场景
├── watch.test.ts           # 短时采样 + NDJSON + 告警
├── store.test.ts           # save / list / compare / trend
├── report-html.test.ts     # 单文件可打开、无外链
├── bundle.test.ts          # 脱敏与文件清单
└── gate.test.ts            # 通过 / 失败退出码
```

无对应运行时或权限时 `test.skip`，不强制 CI 环境安装全部工具。

### 6.3 回归与兼容

- 现有 `src/perf/__tests__/*` 与 `tests/e2e/scenarios/perf/*` 必须全部通过。
- 现有 68 个命令的 JSON 字段不得删除或重命名。
- 新增 envelope 只用于新命令或显式 `--envelope`。
- `npm run typecheck`、`npm run lint`、`npm test` 为合并门禁。

---

## 7. 验收标准

1. `dap perf doctor` 对任何目标都能在零采样前提下给出“可用 / 不可用 / 缺什么 / 怎么修”。
2. `dap perf diagnose --scenario auto` 对 JVM / Go / Python / Node 至少各返回一个 verdict 与 nextAction，且总耗时不超过配置预算。
3. `dap perf watch` 支持 3 种输出，Ctrl-C 后无残留进程，告警退出码正确。
4. `dap perf runs/compare/trend` 能基于 run id 完成回归对比，缺失指标明确标记 unavailable。
5. `dap perf report --html` 生成单文件报告，包含时间线、findings、degradations、完整 JSON。
6. `dap perf bundle` 产物通过凭据与路径脱敏检查。
7. `dap perf gate` 在阈值内 / 外分别返回 0 / 5，并输出可读 violations。
8. `probe --all` 及 `--go` / `--python` / `--node` 生效；CLI 读取 `PerfConfig` 与 `DEBUGGER_PERF_*`。
9. 现有命令、现有测试、现有 JSON 契约保持兼容。
10. 新增能力均有单元测试；e2e 在无环境时安全跳过。

---

## 8. 风险与取舍

| 风险 | 影响 | 对策 |
|------|------|------|
| 新入口与 68 个原子命令重叠 | 维护成本上升 | 新入口只编排，不复制采样逻辑；原子命令保持唯一实现 |
| `diagnose` 自动深采样导致开销 | 生产抖动 | 默认低开销、总预算 30s、破坏性操作双重门禁、doctor 预告 |
| run store 增长 | 磁盘占用 | 默认保留 30 天 / 200 个 run；`runs rm` 与 `clean`；大产物只存路径 |
| HTML / bundle 泄漏敏感信息 | 安全风险 | 统一 `redactValue` + `sanitizeArgs` + `assertNoCredentialLeak`，bundle 生成前强制扫描 |
| 远程 watch 复杂度 | daemon 协议膨胀 | P2 再做；优先本地与 SSH；复用 `perfRun` 流式扩展而非新帧格式 |
| schema 演进破坏下游 | 自动化失效 | 新命令使用 envelope + `schemaVersion`；旧命令保持不变 |
| 平台差异（macOS / Windows） | 能力不一致 | doctor 显式列出替代方案（`sample` / `wpr`），不伪装可用 |
| 符号化依赖外部工具 | 结果不稳定 | `--symbolize` 可选；失败记录 degradation，不阻断主流程 |
| 与现有 `docs/perf/roadmap.md` 重复 | 文档漂移 | 本文作为“诊断 / 易用性”增量设计；实施后同步更新 roadmap 与 README |

---

## 9. 附录

### 9.1 命令速查（新增）

```bash
# 预检
dap perf doctor --pid 3421
dap perf doctor --endpoint http://127.0.0.1:6060/debug/pprof/ --runtime go

# 诊断
dap perf diagnose --pid 3421 --scenario auto
dap perf diagnose --pid 3421 --scenario memory-leak --duration 30s --save --tag release-1.2
dap perf diagnose --session sess_abc --scenario hang --html --out hang.html

# 观测
dap perf watch --pid 3421 --signals cpu,rss,threads,gc --interval 1s --duration 5m
dap perf watch --pid 3421 --signals rss --alert rss>2GB --json-lines

# 历史与回归
dap perf runs list --pid 3421 --last 20
dap perf compare latest~1 latest --metrics cpu,memory,gc
dap perf trend --pid 3421 --metric rss --last 20

# 交付与门禁
dap perf report <run-id> --html --out report.html --open
dap perf bundle <run-id> --out incident.tar.gz --include-artifacts
dap perf gate --baseline runs/release-1.1 --current latest \
  --max-cpu-regression 10% --max-rss-regression 20MB --fail-on warning

# 产物
dap perf artifacts list --pid 3421
dap perf artifacts pull <remote-path> --out ./artifacts
dap perf artifacts clean --older-than 7d
```

### 9.2 场景决策树

```text
程序变慢
├── CPU 持续高
│   ├── 有 JVM / Go / Python / Node 语义工具 -> diagnose --scenario cpu-high
│   └── 原生 / 无符号 -> perf record + symbol-quality
├── 内存持续增长
│   ├── JVM / Go / Node -> diagnose --scenario memory-leak
│   ├── Python -> py-spy + tracemalloc 指引
│   └── 原生 -> massif / heaptrack（包装启动）
├── 周期性停顿
│   ├── JVM -> gc / jfr
│   ├── Node -> --trace-gc -> node-gc
│   └── .NET -> dotnet-counters / gcdump
├── 卡死 / 无响应
│   ├── diagnose --scenario hang
│   └── 无响应且无法 Attach -> gdb-stack / eu-stack
└── IO 慢
    ├── diagnose --scenario io-slow
    └── strace / bpftrace / /proc/<pid>/io
```

---

## 10. 命令整合与面向 AI Agent 的输出专项分析

本章回应两个新增问题：一是 68 个平铺子命令是否应整合（例如收敛为参数），二是是否应额外提供 Markdown 等供 AI Agent 使用的输出。结论先行：**应当整合，但不删除旧命令；应当提供 Markdown 与机器可读清单两条通道，而不是只加一种“人类可读”格式。**

### 10.1 现状：命令面过大的具体成本

| 成本 | 具体表现 |
|------|---------|
| 发现成本 | `dap perf --help` 一次平铺 68 行，任务导向入口（“我只是想看看 CPU 为什么高”）与原子工具（`jmap -histo`）混在一起，新用户无法判断该用哪条 |
| 命名不一致 | 同类能力命名分裂：`cpu` / `cpu-stat` / `async-cpu` / `go-cpu` / `node-cpu` / `py-record` / `rust-cpu` / `dotnet-cpu` / `ruby-cpu` / `php-cpu`；JVM 用 `histo`，Go 用 `go-heap`，Node 用 `node-heap` |
| 参数漂移 | 通用参数（`--format` / `--output-file` / `--duration`）在各命令中被忽略或单位不同；`probe --all/--go/--python/--node` 已声明却未生效 |
| 脚本与 Agent 难枚举 | 没有“能力清单”接口，Agent 只能 grep 帮助文本；不知道某能力是否破坏性、需要哪些参数、输出什么结构 |
| 帮助降噪不可行 | commander 没有原生的子命令隐藏；直接删除旧命令会破坏兼容与既有测试 |

因此“命令太多”是真实问题，但解法不是简单地把语义不同的命令硬压成一个参数（例如把 `cpu` 与 `off-cpu`、`c2c` 合成一个 `--mode` 会造成参数组合爆炸、帮助更难读）。

### 10.2 整合方案：规范入口 + 参数化能力 + 能力清单

采用“**二级命名空间 + capability 参数**”的规范入口，旧命令原样保留为 legacy：

```bash
# 规范入口：能力名作为参数
dap perf run <capability> [target flags] [--format text|json|md]

# 发现入口
dap perf list [--group <group>] [--runtime <runtime>] [--format table|json|md]
dap perf capabilities            # list 的别名

# Agent 入口：输出能力清单与调用契约
dap perf agent [<capability>] [--format json|md]
```

设计原则：

1. **run 只做编排，不复制采样逻辑**：每个 capability 直接调用既有 `PerfAnalyzer` 方法，保持原子命令是唯一实现。
2. **只把“同一资源的不同视图”参数化**：CPU 的 `profile/stat/offcpu/c2c/async` 收敛到 `cpu.*`；内存的 `heap/histo/dump/diff` 收敛到 `mem.*`；线程的 `dump/hang/lock` 收敛到 `thread.*`。语义差异大的能力仍是独立 capability，而不是同一个命令的互斥参数。
3. **旧命令保留**：`dap perf cpu`、`dap perf go-heap` 等继续可用；文档与 `--help` 把 `run` 标为推荐路径，把旧命令标注为 legacy / advanced。这样避免破坏兼容、测试与现有脚本。
4. **help 降噪靠分组而非删除**：`perf --help` 顶部给出 Getting started / Diagnose / Delivery / Advanced 分组；`list` 提供可筛选的完整目录。
5. **未知 capability 直接报错并给相近建议**，退出码 2，避免 Agent 猜错后静默成功。

### 10.3 能力命名与旧命令映射

命名统一为 `<domain>.<action>`，全小写，点号分隔。下表为规范能力与 legacy 命令、底层 API 的映射（部分）：

| capability | 旧命令 | 底层 API | 说明 |
|------------|--------|----------|------|
| `cpu.profile` | `cpu` | `compose.cpuProfile` | 跨运行时 CPU 采样 |
| `cpu.stat` | `cpu-stat` | `cpu.stat` | `perf stat` 计数器 |
| `cpu.offcpu` | `off-cpu` | `jvm.wall` / `goTrace.fgprof` / `native.offCpu` | off-CPU / wall |
| `cpu.c2c` | `c2c` | `native.c2c` | 伪共享 |
| `cpu.async` | `async-cpu` | `jvm.asyncCpu` | JVM async-profiler |
| `mem.heap` | `heap` | `heap.inspect` | JVM 堆概览 |
| `mem.histo` | `histo` | `heap.histogram` | 对象直方图（`--live` 破坏性） |
| `mem.dump` | `dump` | `heap.dump` | 堆转储（破坏性） |
| `mem.diff` | `diff` | `compose.heapDiff` | 增长 / 泄漏 |
| `mem.profile` | `memory` | `compose.memoryProfile` | 跨运行时内存画像 |
| `thread.dump` | `threads` | `threads.dump` | 线程 / 栈 |
| `thread.hang` | `hang` | `compose.hang` | 卡死 / 死锁 |
| `thread.lock` | `lock` | `compose.lock` | 锁竞争 / 竞态 |
| `gc.sample` | `gc` | `compose.gcAnalysis` | GC 统计 |
| `gc.jfr` | `jfr` | `compose.jfrAnalysis` | JFR 录制 / 摘要 |
| `trace.run` | `trace` / `go-trace` | `compose.traceAnalysis` | 执行轨迹 |
| `io.profile` | `io` | `compose.ioProfile` | IO 画像 |
| `syscall.summary` | `syscalls` | `syscall.summary` | 系统调用汇总 |
| `system.snapshot` | `system` | `system.*` | 进程 / 系统 / cgroup |
| `vm.jinfo` / `vm.nmt` / `vm.jattach` | `jinfo` / `nmt` / `jattach` | `jvm.*` | JVM 运行时信息 |
| `checkup` | `checkup` | `compose.checkup` | 全量体检 |
| `baseline` | `baseline` | `compose.baseline` | 基线采集 / 对比 |
| `go.*` | `go-cpu/go-heap/go-goroutine/go-trace/go-bench` | `go.*` / `goTrace.*` | Go 专属 |
| `python.*` | `py-dump/py-record/py-instrument/py-scalene/py-line` | `python.*` | Python 专属 |
| `node.*` | `node-cpu/node-heap/node-gc/node-report/node-loop/node-snapshot` | `node.*` / `nodeDiagnostics.*` | Node 专属 |
| `rust.*` / `dotnet.*` / `ruby.*` / `php.*` | 同名 `*-*` | 对应 Profiler | 运行时专属 |
| `flame.render` / `speedscope.convert` / `push.continuous` | `flame` / `speedscope` / `push` | `visualize.*` / `continuous.*` | 可视化与持续 profiling |

参数化边界：`run` 继承全部目标参数（`--pid/--port/--name/--endpoint/--jmx/--remote/--session/--runtime`），并提供与旧命令一致的通用参数（`--duration/--interval/--top/--timeout/--json/--format/--output-file/--yes/--allow-destructive`）。能力专属参数按需出现，未提供时报明确错误而不是静默忽略。

### 10.4 为什么需要面向 AI Agent 的输出（而不只是人类可读）

当前输出以原始 JSON 或零散文本为主，对 Agent 有三个具体障碍：

1. **Token 效率低且结构不稳定**：整份 `CheckupReport` 直接打印可能上万 token，且字段随 runtime 变化；Agent 需要“结论 + Top-N + 建议”，而不是完整对象。
2. **缺少可执行下一步**：只给 findings 不给命令，Agent 需要自己推断 `dap perf ...` 调用，容易编造不存在的参数。
3. **缺少能力自描述**：Agent 无法知道有哪些 capability、哪些是破坏性、输出是什么，只能靠猜测。

因此提供两条通道，职责分离：

| 通道 | 面向 | 目标 |
|------|------|------|
| `--format md` | LLM 阅读 | 结论优先、结构稳定、Top-N 截断有标记、含 next actions、末尾附完整 JSON |
| `--format json`（envelope） | 程序 / Agent 工具调用 | 稳定字段、`schemaVersion`、可直接解析 |
| `dap perf agent --format json/md` | Agent 的“能力发现” | capability 清单、参数、示例、破坏性、输出类型、退出码 |

Markdown 并不是“更花哨的 text”，而是有明确契约的 LLM 格式：

- 固定区块顺序：`Summary` → `Verdict`（若有）→ `Findings` 表 → `Top-N` 表 → `Timeline`（若有）→ `Degradations` 表 → `Next actions` → `Appendix`（完整 JSON，fenced）。
- 表格列固定，便于模型对齐：Findings 为 `severity | code | message`；Top-N 为 `# | name | value`。
- Top-N 默认 10，超出写 `… N more (see appendix)`；**不再静默截断**（修复现有 `report.ts` 每节 4000 字符截断）。
- 数值格式化：字节用 `MiB/GiB`，百分比 1 位小数，时间 ISO-8601；不输出 ANSI 颜色（便于管道与模型读取）。
- 末尾 `Appendix` 保留完整（且已脱敏）的 JSON，满足“既要紧凑又要不丢数据”。
- 首行附加 `<!-- perf schemaVersion: 1 -->`，便于解析器识别版本。

纯 JSON 与 Markdown 的取舍：JSON 适合工具调用与断言，Markdown 适合模型阅读与总结；二者由同一份数据渲染，禁止各自维护逻辑，避免漂移。默认：交互终端用 text，Agent 显式用 `--format md`，程序显式用 `--format json`。

### 10.5 统一结果信封与能力清单结构

```ts
export const PERF_SCHEMA_VERSION = 1;

export interface PerfCapabilityManifest {
  schemaVersion: number;
  name: string;
  group: string;
  description: string;
  runtimes: PerfRuntime[] | "all";
  legacy?: string;
  destructive: boolean;
  outputKind: string;
  options: Array<{ flag: string; description: string; value?: string }>;
  example: string;
}

export interface PerfResultEnvelope<T> {
  schemaVersion: number;
  kind: string;
  runId: string;
  createdAt: string;
  target?: PerfTarget;
  result: T;
  degradations: Degradation[];
}
```

- 新命令（`run` / `list` / `agent` / `doctor` / `diagnose`）默认使用 envelope；旧命令通过 `--envelope` 可选启用，默认保持旧字段不变。
- capability 清单既用于 `list` 渲染，也用于 `agent` 的机器契约；`run` 在启动时校验 capability 是否存在，并对未知名字给出相近建议。
- 退出码沿用 4.7 契约：0 成功、1 通用失败、2 目标/参数无效、3 工具不可用、4 权限/确认、5 门禁失败、6 部分成功、130 取消。

### 10.6 修订后的分阶段实施计划（与第 5 节合并）

在原有 P0 / P1 / P2 基础上，插入“整合与 Agent 输出”为 **P0.5**，因为它直接决定命令面与输出契约，且是后续 diagnose / watch 的公共底座：

| 阶段 | 任务 | 交付物 | 验收 |
|------|------|--------|------|
| P0 | 配置接入、probe 修复、报告截断修复、退出码契约、doctor | 见 5.1 | 见 5.1 |
| **P0.5 整合与 Agent 输出** | capability 目录 + `run` 分发 + `list` / `capabilities` + `agent` + `--format md` + envelope | `src/perf/catalog.ts`、`src/perf/schema.ts`、`src/perf/markdown.ts`、`src/cli/perf.ts` | `run <capability>` 覆盖核心能力；`list --format json/md` 输出稳定清单；所有结果命令支持 `--format md`；未知 capability 返回 2 |
| P1 | diagnose、watch、runs/compare/trend、bundle、gate | 见 5.2 | 见 5.2 |
| P2 | TUI、OTel/Pyroscope、符号化、远程路由、daemon watch | 见 5.3 | 见 5.3 |

P0.5 的落地顺序（也是本次代码修改顺序）：

1. **类型与目录**：新增 `schemaVersion` / envelope、`PerfCapability` 目录（纯数据，可序列化）。
2. **统一输出**：`emitResult` 支持 `md`；`--format` 不再默认 `json`；修复 `report.ts` 的 4000 字符截断。
3. **CLI 入口**：注册 `run` / `list` / `capabilities` / `agent`；`run` 以表驱动方式调用既有 analyzer。
4. **配置接入**：perf 命令组 `preAction` 懒加载 `PerfConfig`，按 `flag > env > config > default` 合并。
5. **probe 修复**：`--all/--go/--python/--node/--runtime` 生效。
6. **doctor**：零采样预检工具、权限、端点与配置来源。
7. **测试与回归**：新增 catalog / markdown / schema / doctor 单测；现有测试全绿。

### 10.7 兼容与迁移

- **旧命令默认隐藏、按需启用**：`run` 覆盖全部能力后，默认不再注册旧平铺命令；设置 `DEBUGGER_PERF_LEGACY=1` 可恢复，作为兼容逃生口。帮助输出只保留规范入口，降低噪声。
- **JSON 契约稳定**：旧命令 JSON 字段不删不改名；envelope 只用于新命令或显式 `--envelope`。
- **`--format` 语义统一**：`text | json | md | markdown`；未指定时沿用全局输出模式，不再默认 `json`。
- **能力命名冻结**：`<domain>.<action>` 一经发布不重命名；新增能力只追加，避免 Agent 缓存失效。
- **未知字段容忍**：Markdown / JSON 消费者应忽略未知字段；渲染层新增区块不影响旧解析器。
- **文档同步**：实施后更新 `docs/perf/README.md` 与 `docs/perf/roadmap.md`，把 `run` / `list` / `agent` 列为推荐入口。

### 10.8 实施进展（2026-12-01）

| 阶段 | 状态 | 已落地内容 |
|------|:----:|-----------|
| P0 | 完成 | 配置接入 CLI（`preAction` 懒加载 `PerfConfig`）、`probe --all/--go/--python/--node/--runtime` 生效、报告 Markdown 截断移除、退出码契约、`doctor` 预检 |
| P0.5 整合与 Agent 输出 | 完成 | 67 个 capability 目录、`run` 分发器、`list`/`capabilities`、`agent`、`--format md`、`--envelope`、能力清单与示例 |
| P1 诊断与交付 | 完成 | `diagnose`（场景化体检 + verdict + nextActions）、`watch`（时间线 + 告警）、`runs`/`compare`/`trend`（本地运行存储）、`report --html`、`bundle`（含 manifest 哈希与 tar.gz）、`gate`（回归阈值，退出码 5）、`artifacts list/clean` |
| P2 | 暂缓 | 交互式 TUI、OTel/Pyroscope 自动导出编排、符号化流水线、远程路由自动化、daemon 持续采样 |

落地细节：

- **能力全量覆盖**：`run` 现已覆盖 `diagnose`、`go.bench`、`rust.bench` 等此前未实现的能力，所有目录项 `implemented: true`。
- **旧命令默认移除**：旧的 68 个平铺命令不再默认注册；`DEBUGGER_PERF_LEGACY=1` 可恢复。`probe`、`doctor` 与交付类命令保留为规范入口。
- **存储**：新增 `plugins.perf.storageDir`（默认 `.dap/perf`）与 `DEBUGGER_PERF_STORAGE_DIR`；运行记录写入 `runs/<id>/{meta,report}.json`，不可写时降级为内存。
- **验证**：`npm run typecheck`、`npm run lint`、`npm run build` 通过；单元测试 1205 项中 1202 通过，3 项既有 JMX live streaming 用例因无本地 JMX 端点失败（环境依赖，与本次改动无关）。新增 store/gate/diagnostics/html/bundle/artifacts 共 20 项用例全部通过。
