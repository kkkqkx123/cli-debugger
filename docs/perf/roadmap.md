# 实施路线图与测试策略

## 1. 总体策略

分阶段实施，每阶段产出可运行、可测试的增量。优先级原则：

1. 先落地**跨平台、无权限门槛**的工具链（JDK Attach 类）
2. 再落地**运行时标准接口**的工具链（Go pprof HTTP / Node CDP，天然支持远程）
3. 最后落地**依赖平台权限**的工具链（perf / valgrind / bpftrace）
4. 在 Phase 0 与 Phase 1 之间插入 **Phase 0.5 可行性修正**：先解决目标解析、daemon 链路、错误类型、配置加载等阻塞项，避免在错误假设上实现
5. 增强工具（JFR / off-CPU / trace / 诊断报告 / 符号化）与远程持续 profiling 分别放入 Phase 2.5 / Phase 3.5，不阻塞主路径

```mermaid
graph LR
    A["Phase 0: 基础骨架"] --> A2["Phase 0.5: 可行性修正"]
    A2 --> B["Phase 1: JDK 工具链"]
    B --> C["Phase 2: 语言运行时工具链"]
    C --> C2["Phase 2.5: 增强工具"]
    C2 --> D["Phase 3: 原生与系统工具链"]
    D --> E["Phase 4: 组合 API + CLI 收口"]
    E --> E2["Phase 3.5: 远程与持续 profiling"]
```

## 2. Phase 0 — 基础骨架（约 1 个里程碑）

**目标**：能力域框架可用，为后续阶段铺路。

| 任务 | 产物 |
|------|------|
| `src/perf/` 目录骨架、`index.ts` 导出 | 模块结构 |
| `types.ts` 数据模型（PerfTarget、错误、结果类型、按 runtime 映射表） | 类型定义 |
| `errors.ts`：`PerfError` + 错误码 + suggestions | 错误体系 |
| `runner.ts`：`ExternalCommandRunner`（spawn/超时/输出上限/参数校验） | 命令执行器 |
| `registry.ts`：`registerPerfTool` / `getPerfTool` / 工具列表 | 工具注册表 |
| `capability.ts`：工具发现 + `supportsPerf` 守卫 | 能力探测 |
| `target.ts`：`TargetResolver`（pid / port / name / endpoint，复用 ProcessDiscoverer，运行时识别） | 目标解析 |
| `PerfConfigSchema` 挂入配置 + 环境变量前缀 | 配置 |
| 单元测试：runner（mock spawn）、registry、target（mock discoverer） | 测试 |

**验收**：`createPerfAnalyzer()` 可创建、配置可加载、命令可执行（如 `jps -l` 通过 runner 运行并捕获输出）。

## 2.5 Phase 0.5 — 可行性修正（阻塞项）

**目标**：修正 v1 设计中与实际代码不符的假设，确保后续阶段不返工。

| 任务 | 产物 |
|------|------|
| `PerfTargetHint` 契约 + `resolvePerfTargetHint()` | 类型与 capability |
| 协议目标获取：Dlv `ProcessPid`、DAP `process` 事件、LLDB `pid()`、JsDebug `cdpPort` | 协议改动 |
| `/proc` 探针、`ProcessInfo` 扩展、PID 复用校验（starttime） | target / proc |
| `LocalCommandRunner` + 复用 `daemon/launch.ts` 进程组与信号清理 | runner |
| `PerfError` 独立类型（string code + suggestions） | errors |
| `PerfConfigSchema` 单独 parse + `DEBUGGER_PERF_*` 解析 | config |
| daemon `perf.run` / `perf.resolveTarget` IPC 骨架 | daemon |
| 文档修正：示例 API、错误码、bpftrace 参数、路径引用 | docs |

**验收**：

- 5 类 runtime 各能解析出一个 `PerfTarget`（真实进程或 fixture）；
- `jps` 经 runner 执行成功，`SIGINT` 能清理子进程；
- daemon 本地模式可执行 `perf.run`（回显结果）；
- `npm run typecheck` / `npm run lint` / `npm test` 通过。

## 3. Phase 1 — JDK 工具链（P0 能力）

**目标**：jmap / jstack / jstat / jcmd / jps 全链路可用，Java 目标可完成内存与线程诊断。

| 任务 | 产物 |
|------|------|
| `tools/jdk.ts`：基于 `java.home` 的 JDK 工具路径解析与版本匹配 | 工具发现 |
| parsers：`jps` / `jmap-heap` / `jmap-histo` / `jstack` / `jstat` | 解析器 + fixture 测试 |
| `analysis/prober.ts`：`PerfProber`（listJvms / pid / byPort / byName / fromSession） | 高层 API |
| `analysis/heap.ts`：`HeapAnalyzer`（summary / histogram / dump / inspect） | 高层 API |
| `analysis/threads.ts`：`ThreadDumper`（dump / stateStats / series，含死锁解析） | 高层 API |
| `analysis/gc.ts`：`GcMonitor`（sampleOnce / sample / cancel） | 高层 API |
| JDWP：实现 `resolvePerfTargetHint`（Phase 0.5 契约） | 协议联动 |
| 集成测试：启动真实 JVM fixture（复用 `tests/e2e/fixtures/java/SimpleProgram.java`），验证 jps 发现 -> jmap 堆摘要 -> jstack 转储全链路 | 测试 |

**验收**：对本地 Java 进程可完成 `heap.summary()`、`histogram()`、`threads.dump()`、`gc.sample()`，解析结果字段完整。

## 4. Phase 2 — 语言运行时工具链（P1 能力）

**目标**：Go / Python / Node 三个运行时的高价值工具链落地。该阶段工具多为语言标准接口（Go pprof HTTP / CDP），**不依赖本机权限，支持远程目标**。

| 任务 | 产物 |
|------|------|
| Go：`tools/go-pprof.ts`（HTTP 抓取 + 纯 JS pprof 解析，`go tool pprof` 可选）+ parsers `pprof.ts` | Go 工具 |
| Go：`profilers/go.ts`：`GoProfiler`（cpu / heap / goroutine / block / mutex）+ `detect()` pprof 端点探测 | 高层 API |
| Dlv：Phase 0.5 补齐 `ProcessPid` 后实现 `resolvePerfTargetHint`（附带 pprof 端点探测） | 协议联动 |
| Python：`tools/python.ts`（py-spy / cProfile / tracemalloc 封装）+ parsers `pystack.ts` / `pstats.ts` | Python 工具 |
| Python：`profilers/python.ts`：`PythonProfiler`（dump / top / record / runCProfile / traceMemory / objects） | 高层 API |
| DebugPy：Phase 0.5 解析 DAP `process` 事件后实现 `resolvePerfTargetHint`（附带解释器信息） | 协议联动 |
| Node：`tools/node.ts`（--cpu-prof / --heap-prof / --trace-gc / --prof-process）+ parsers `node-cpuprofile.ts` / `node-gc.ts` | Node 工具 |
| Node：`profilers/node.ts`：`NodeProfiler`（parseCpuProfile / parseGcLog / cdpCpuProfile / cdpHeapSnapshot / launch）；复用 `CdpTransport` 新增 `Profiler` / `HeapProfiler` 域 | 高层 API |
| JsDebug：Phase 0.5 暴露 `cdpPort` 后实现 `resolvePerfTargetHint` | 协议联动 |
| 集成测试：Go fixture（`tests/e2e/fixtures/go/` 开启 pprof）验证 pprof 全链路；Python/Node 真实进程验证 py-spy / CDP | 测试 |

**验收**：对 Go 进程（开 pprof 端点）可完成 `go.cpu()` / `go.goroutine()`；Python 进程可 `python.dump()`；Node 进程可 `node.cdpCpuProfile()`，均产出统一模型。

## 4.5 Phase 2.5 — 增强工具（P1/P2，不阻塞主路径）

**目标**：补齐 off-CPU、执行轨迹、锁竞争、诊断报告、符号化等 v1 未覆盖的盲区。

| 任务 | 产物 |
|------|------|
| JVM：`tools/jfr.ts` + `parsers/jfr.ts` + `profilers/jvm.ts`（JFR），`tools/async-profiler.ts`（wall/alloc/lock） | JFR / async-profiler |
| JVM：`jinfo`、`jhsdb`、`jattach`、`jcmd VM.native_memory` | JDK 诊断补充 |
| Go：`tools/go-trace.ts` + `parsers/go-trace.ts` + `profilers/go-trace.ts`（trace / fgprof / bench profile） | Go trace |
| Python：pyinstrument / scalene / line_profiler / viztracer / objgraph | Python 增强 |
| Node：`tools/node-report.ts` + `parsers/node-report.ts` + `profilers/node-report.ts`（诊断报告 / trace_events / perf_hooks / heapsnapshot） | Node 诊断 |
| 原生：cachegrind / helgrind / drd / perf off-cpu / c2c / lock / bcc / gdb / symbol quality | 原生增强 |
| 系统：`tools/system.ts` + `parsers/system.ts` + `analysis/system.ts`（pidstat / IO / smaps_rollup / cgroup / 容器） | 系统资源 |
| 组合：`cpuDiff` / `jfrAnalysis` / `traceAnalysis` / `lock` / `ioProfile` | 组合 API |
| 测试：JFR fixture、trace fixture、helgrind 输出、Node 诊断报告 fixture | 测试 |

**验收**：JVM 可产出 JFR 摘要与 async-profiler wall；Go 可产出 trace 时间线；Node 可读取事件循环延迟；原生可检测锁竞争；系统指标可进入 `checkup`。

## 5. Phase 3 — 原生与系统工具链（P1/P2 能力，依赖平台）

**目标**：原生目标（C/C++/Rust）与系统级工具的 CPU 与内存分析能力。

| 任务 | 产物 |
|------|------|
| `capability.ts` 扩展：`perf_event_paranoid` 读取 + 试运行探测 | perf 能力探测 |
| `tools/perf.ts`：`perf stat` / `record` / `report --stdio` / `--folded` 封装 | perf 工具 |
| parsers：`perf-stat` / `perf-report`（含 folded 解析） | 解析器 + fixture 测试 |
| `analysis/cpu.ts`：`CpuProfiler`（stat / profile / foldedStacks / top） | 高层 API |
| `tools/valgrind.ts` + parsers `callgrind.ts` / `massif.ts`；`analysis/memory.ts`：`MemoryAnalyzer`（massif / heaptrack / gperftoolsHeap / memcheck） | 原生内存工具 |
| `tools/syscall.ts` + parser `strace-summary.ts`；`analysis/syscall.ts`：`SyscallTracer`（summary / librarySummary / trace） | 系统调用工具 |
| LLDB：Phase 0.5 暴露 `pid()` 后实现 `resolvePerfTargetHint`（native 目标） | 协议联动 |
| 与调试协同：JDWP suspend 后采样（保证符号稳定） | 集成点 |
| 集成测试：Linux 环境对真实进程执行 `perf stat` / `valgrind massif`（无权限则标记 skip） | 测试 |

**验收**：`cpu.profile()` 产出 hotSpots 与折叠栈数据；原生目标 `memory.massif()` 可用；无权限环境给出明确建议而非崩溃。

## 6. Phase 4 — 组合 API + CLI + SDK 收口

**目标**：交付面向用户的完整能力，跨 runtime 组合 API 与 daemon 入口就绪。

| 任务 | 产物 |
|------|------|
| `compose/checkup.ts`：`performanceCheckup` + 规则引擎（Finding + `ruleOverrides`，按 runtime 分发） | 组合 API |
| `compose/`：`cpu-profile` / `cpu-diff` / `heap-diff` / `memory-profile` / `gc-analysis` / `jfr-analysis` / `trace-analysis` / `lock` / `io` / `hang` / `baseline` | 组合 API |
| `report.ts`：markdown / json 报告 + 脱敏 + `degradations` + 时间轴对齐 | 报告 |
| `security.ts`：开销等级（低/中/高/STW）与双重门禁 | 安全 |
| SDK：`Debugger.perf` 访问器 + `createPerfAnalyzer` 导出 + `./perf` 包导出 + `PerfPresets` | SDK 集成 |
| daemon：`perf.run` / `perf.resolveTarget` + `DaemonCommandRunner` | daemon 集成 |
| CLI：`dap perf` 完整命令组（probe / cpu / cpu-stat / off-cpu / trace / memory / gc / checkup / diff / cpu-diff / hang / lock / io / system / baseline + 各语言专属） | CLI 集成 |
| 文档：同步 `docs/命令速查.md`、`README.md` 能力清单 | 文档 |
| 端到端测试：`dap perf checkup` 对 JVM / Go / Python / Node 各执行一次；daemon 与远程端点各一次 | 测试 |

**验收**：CLI / SDK / daemon 三入口均可完成一次完整性能体检（任意受支持 runtime），报告含 findings 与降级披露；高风险命令必须双重门禁。

## 6.5 Phase 3.5 — 远程与持续 profiling（P2）

**目标**：覆盖远程 JVM、远程执行、持续 profiling 与可视化闭环。

| 任务 | 产物 |
|------|------|
| `remote.ts`：JVM JMX / `jstatd` / JFR streaming | 远程 JVM |
| daemon artifact 拉取与清理（`.hprof` / `.jfr` / `.pprof` / `perf.data`） | 产物管理 |
| SSH transport（可选，独立于 daemon） | 远程执行 |
| Pyroscope / Grafana Alloy / Parca 持续上报适配 | 持续 profiling |
| 可视化：折叠栈 -> inferno / speedscope / `pprof -http` 生成与打开 | 可视化 |
| 测试：远程 JVM（无本机 Attach）、远程 Go/Node、容器 cgroup | 测试 |

**验收**：远程 JVM 在无本机 Attach 的情况下可产出 JFR 报告；远程 Go/Node 可完成一次 checkup；大产物可拉取并按策略清理。

### 6.6 Phase 3.5 实施状态（已落地）

| 路线图任务 | 落点 |
|------|------|
| `remote.ts`：JMX / `jstatd` / JFR streaming | `remote.ts`（`parseJstatdEndpoint` / `probeJstatd` / `isJstatdEndpoint` + JMX 解析/探活）；`tools/jdk.ts#runJstatRemote`（`jstat -gc vmid@host` 走 RMI，无需本机 Attach）；`analysis/gc.ts#sampleRemote`；`compose/gc-analysis.ts` + `checkup` 的 jstatd 分支；`profilers/jvm.ts#jfrStream` 轮询实现（start→周期 dump→parse→onSample，cancel 停止） |
| daemon artifact 拉取与清理 | `DaemonCommands.perfArtifact` + 服务端白名单/大小限制 + `DaemonCommandRunner.pullArtifact`；`keepArtifacts` / `maxOutputBytes` 清理策略 |
| SSH transport | `src/perf/ssh-runner.ts`（`parseSshEndpoint` / `quoteShellArg` / `buildSshCommand` + `SshCommandRunner implements ExternalCommandRunner` + `probeSshHost`）；`PerfTarget.sshEndpoint`；CLI `dap perf exec --ssh` |
| Pyroscope / Alloy / Parca 持续上报 | `src/perf/continuous.ts`（`pushFoldedStacks` 通用 HTTP 推送，`pushPyroscope` / `pushPprofFile` 按 `POST /ingest?name=&format=` 构造，兼容 Alloy `pyroscope.receive_http`；Parca 侧复用 folded 文本推送） |
| 可视化 | `src/perf/visualize.ts`（`foldedToSpeedscope` + `saveSpeedscope`、`renderFlamegraphSvg` inferno→flamegraph.pl 降级链、`openPprofHttp`、`openPath`）；CLI `dap perf flame` / `dap perf speedscope`；`PerfReporter.saveFolded` |
| 测试 | e2e `remote.test.ts`（真 `jstatd` RMI 采样、jstatd URL `gcAnalysis`、JFR 流、endpoint 分类、cgroup）；unit `ssh` / `continuous`（本地 HTTP stub）/ `visualize` / `remote-endpoints` |

说明：纯 JMX RMI 客户端（`service:jmx:` 直读 JFR 流）未实现——需在客户端内实现 JRMI 协议，超出本阶段范围；远程 JMX 目标会返回明确指引（改用 `jstatd://` 或经 daemon 在目标主机执行）。SSH 传输为独立通道，不依赖 daemon。

## 7. 测试策略

### 7.1 单元测试（`src/perf/__tests__/`）

| 模块 | 测试方式 |
|------|---------|
| `runner.test.ts` | mock `spawn`（success / non-zero / timeout / maxOutputBytes / `rawArgs` 脚本 / 进程组清理） |
| `target.test.ts` | mock `ProcessDiscoverer`（findProcessByPort / findProcessByName / 多结果 / 运行时识别 / PID 复用 / startTime 变化） |
| `registry.test.ts` | register / duplicate / get / unregister 语义 |
| parsers 各文件 | 真实工具输出的 fixture 文本（jmap / jstack / jstat / pprof / py-spy / trace-gc / **jfr** / **go-trace** / **node-report** / callgrind / **cachegrind** / **helgrind** / massif / **perf-offcpu** / **system** / strace，含 Windows/Linux 变体、异常格式） |
| `tools/jdk.test.ts` | java.home 推导、PATH 降级、版本不匹配警告 |
| `tools/go-pprof.test.ts` | 端点探测、HTTP 超时、纯 JS pprof 解析（`go tool pprof` 可选路径） |
| `compose/checkup.test.ts` | 组装各 runtime mock 结果，断言 Finding 规则触发、`ruleOverrides` 与工具链分发 |
| `compose/hang.test.ts` | 构造死锁/阻塞/自旋/off-CPU 四组 mock dump，断言 verdict（jvm / go / python 变体） |
| `compose/lock.test.ts` / `io.test.ts` / `cpu-diff.test.ts` | 锁竞争、IO 聚合、CPU 回归对比 |
| `daemon-runner.test.ts` | mock IPC（`perf.run` / `perf.resolveTarget` / artifact 回传） |
| `security.test.ts` | 开销等级门禁、`--yes` 校验、报告脱敏 |

### 7.2 集成测试（真实运行时）

复用现有 fixtures，新增 `tests/e2e/scenarios/perf/`：

```text
tests/e2e/scenarios/perf/
├── index.ts
├── jdk-discovery.test.ts      # jps 发现 + target 解析
├── heap.test.ts               # jmap -heap / -histo / -dump
├── threads.test.ts            # jstack 转储 + 死锁 fixture
├── gc.test.ts                 # jstat 采样
├── jfr.test.ts                # JFR start/dump + jfr print --json（JDK 14+）
├── async-profiler.test.ts     # async-profiler wall/alloc（无权限 skip）
├── go-pprof.test.ts           # Go fixture 开 pprof 端点：cpu / heap / goroutine
├── go-trace.test.ts           # runtime/trace + trace 摘要
├── python.test.ts             # py-spy dump / record（Linux/macOS）
├── node.test.ts               # CDP Profiler 采样 / --trace-gc 日志解析
├── node-report.test.ts        # 诊断报告 / perf_hooks 事件循环延迟
├── lock-io.test.ts            # perf lock / helgrind / /proc/<pid>/io
└── daemon-remote.test.ts      # daemon perf.run + 远程 Go/Node 端点
```

环境要求：JDK 17+（`JAVA_HOME`，JFR streaming 需 14+）、Go 1.21+、Python 3.8+（py-spy 按平台与 `ptrace_scope` 跳过）、Node 18+。fixture 进程以普通模式启动即可（jmap 走 Attach，Go/Node 走 HTTP/CDP，均不依赖调试端口）。Linux + perf/valgrind/helgrind 在无权限时标记 skip，不作为失败。

### 7.3 端到端测试

`dap perf checkup` 对 JVM / Go / Python / Node 真实进程各执行一次，断言报告 JSON 的 sections（process / system / memory / threads / gc / cpu / offCpu / lock / io）按 runtime 正确填充，且 `degradations` 明确列出跳过项；CLI 退出码（0/1/2/3/4）符合约定。daemon 模式与远程端点各验证一次。

### 7.4 无权限/降级场景测试

- 模拟 perf 不可用：断言 checkup 跳过 cpu 段并输出 `suggestions`
- 模拟远程目标：断言给出远程主机提示；Go/Node HTTP 类不受影响
- 模拟远程 JVM 无 JMX：断言提示开启 JMX / JFR streaming；开启后可读 JFR
- 模拟 Go 未开 pprof 端点：断言给出 `net/http/pprof` 引导建议
- 模拟非 JVM 目标：断言 heap/threads/gc 段标记 n/a（`TargetNotJvm`）
- 模拟容器：断言 cgroup / memcg 指标可用，Attach 失败给出 `jattach` / `SYS_PTRACE` 提示
- 模拟符号缺失：断言触发 `CPU_SYMBOL_POOR` 并建议 debuginfod / `-g` 重编译
- 模拟 PID 复用：断言返回 `InvalidTarget`，不误分析新进程
- 模拟 daemon 不可达：断言明确错误，不静默在本地误执行
- 模拟 bpftrace 脚本：断言 `rawArgs` 放行且仍不经 shell

## 8. 风险与对策

| 风险 | 影响 | 对策 |
|------|------|------|
| JDK Attach 对版本敏感（jmap 版本不匹配） | 命令失败 | java.home 自动匹配 + 版本探测 + 明确错误码 |
| JDK 9+ 模块化后 jmap/jstack 行为差异 | 解析差异 | parser 支持多版本输出变体 |
| Go 目标未开启 pprof 端点 | 全链路不可用 | `GoProfiler.detect()` 探测 + 引导建议（需重编译/重启） |
| py-spy 在容器/受限环境无法 attach | Python 分析不可用 | 降级建议 cProfile 包装运行 |
| Node 目标未开 --inspect | CDP 采样不可用 | 建议重启加 `--inspect` 或启动期 `--cpu-prof` |
| perf 采样无符号（JIT/优化） | 画像失真 | `-g` 调用栈 + 符号缺失检测（`CPU_SYMBOL_POOR`）+ async-profiler 建议 |
| 大对象直方图/pprof 输出巨大 | 内存/IO | `maxOutputBytes` 上限 + top-N 截断 |
| 容器/CI 环境无权限 | 功能不可用 | 能力探测 + 降级 + 明确提示 |
| 与调试会话并发（suspend 期间 attach） | 采样偏差 | 文档化协同场景；JDWP suspend 后采样作为推荐路径 |
| 协议客户端拿不到目标 PID | `PerfCapable` 无法工作 | Phase 0.5 补齐 dlv / DAP / LLDB / JsDebug 的目标获取 |
| daemon / 远程目标在另一主机 | 本地工具 attach 失败 | `DaemonCommandRunner` + 明确错误，不静默降级 |
| PID 复用（目标退出后 PID 被占用） | 误分析新进程 | `startTime` 校验 + `InvalidTarget` |
| JFR 版本差异（JDK 8 无 streaming） | 远程 JVM 不可用 | 版本探测 + 降级 `jcmd JFR.dump` |
| 生产环境 STW / dump 开销 | 业务抖动 | 开销等级 + `allowDestructive` + `--yes` |
| 符号缺失 / JIT 栈 | 画像失真 | `CPU_SYMBOL_POOR` + debuginfod + `PreserveFramePointer` |
| bpftrace 脚本被参数白名单拒绝 | 功能不可用 | `rawArgs` / 脚本文件，仍不经 shell |
| 大型产物（hprof / perf.data） | 磁盘与传输压力 | `maxOutputBytes` + 大小限制 + `keepArtifacts` 策略 |

## 9. 里程碑建议

| 里程碑 | 范围 | 验证 |
|--------|------|------|
| M0 | Phase 0.5 | 5 类 runtime 均可解析 `PerfTarget`；daemon `perf.run` 回显；typecheck / lint / test 通过 |
| M1 | Phase 0 + Phase 1 | `npm run test` + JDK 集成测试通过 |
| M2 | Phase 2 | Go / Python / Node 工具链可用（含远程 HTTP/CDP） |
| M3 | Phase 2.5 | JFR / async-profiler / Go trace / Node 诊断 / 原生锁与 off-CPU 可用 |
| M4 | Phase 3 | Linux perf / valgrind 采样可用，无权限场景降级正常 |
| M5 | Phase 4 | `dap perf checkup` 多 runtime E2E 通过，CLI / SDK / daemon 三入口可用 |
| M6 | Phase 3.5 | 远程 JVM（无本机 Attach）与远程 Go/Node 可产出报告；产物可拉取清理 |

每个里程碑完成时同步更新本目录文档与 `docs/命令速查.md`、`README.md` 的功能清单。
