# 实施路线图与测试策略

## 1. 总体策略

分五个阶段实施，每阶段产出可运行、可测试的增量。优先级原则：

1. 先落地**跨平台、无权限门槛**的工具链（JDK Attach 类）
2. 再落地**运行时标准接口**的工具链（Go pprof HTTP / Node CDP，天然支持远程）
3. 最后落地**依赖平台权限**的工具链（perf / valgrind / bpftrace）

```mermaid
graph LR
    A["Phase 0: 基础骨架"] --> B["Phase 1: JDK 工具链"]
    B --> C["Phase 2: 语言运行时工具链"]
    C --> D["Phase 3: 原生与系统工具链"]
    D --> E["Phase 4: 组合 API + CLI 收口"]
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

## 3. Phase 1 — JDK 工具链（P0 能力）

**目标**：jmap / jstack / jstat / jcmd / jps 全链路可用，Java 目标可完成内存与线程诊断。

| 任务 | 产物 |
|------|------|
| `tools/jdk.ts`：基于 `java.home` 的 JDK 工具路径解析与版本匹配 | 工具发现 |
| parsers：`jps` / `jmap-heap` / `jmap-histo` / `jstack` / `jstat` | 解析器 + fixture 测试 |
| `api/prober.ts`：`PerfProber`（listJvms / pid / byPort / byName / fromSession） | 高层 API |
| `api/heap.ts`：`HeapAnalyzer`（summary / histogram / dump / inspect） | 高层 API |
| `api/threads.ts`：`ThreadDumper`（dump / stateStats / series，含死锁解析） | 高层 API |
| `api/gc.ts`：`GcMonitor`（sampleOnce / sample / cancel） | 高层 API |
| JDWP 客户端实现 `PerfCapable.resolvePerfTarget` | 协议联动 |
| 集成测试：启动真实 JVM fixture（复用 `tests/e2e/fixtures/java/SimpleProgram.java`），验证 jps 发现 -> jmap 堆摘要 -> jstack 转储全链路 | 测试 |

**验收**：对本地 Java 进程可完成 `heap.summary()`、`histogram()`、`threads.dump()`、`gc.sample()`，解析结果字段完整。

## 4. Phase 2 — 语言运行时工具链（P1 能力）

**目标**：Go / Python / Node 三个运行时的高价值工具链落地。该阶段工具多为语言标准接口（Go pprof HTTP / CDP），**不依赖本机权限，支持远程目标**。

| 任务 | 产物 |
|------|------|
| Go：`tools/go-pprof.ts`（HTTP 抓取 + go tool pprof 解析）+ parsers `pprof.ts` | Go 工具 |
| Go：`api/go.ts`：`GoProfiler`（cpu / heap / goroutine / block / mutex）+ `detect()` pprof 端点探测 | 高层 API |
| Dlv 客户端实现 `PerfCapable.resolvePerfTarget`（附带 pprof 端点探测） | 协议联动 |
| Python：`tools/python.ts`（py-spy / cProfile / tracemalloc 封装）+ parsers `pystack.ts` / `pstats.ts` | Python 工具 |
| Python：`api/python.ts`：`PythonProfiler`（dump / top / record / runCProfile / traceMemory / objects） | 高层 API |
| DebugPy 客户端实现 `PerfCapable.resolvePerfTarget`（附带解释器信息） | 协议联动 |
| Node：`tools/node.ts`（--cpu-prof / --heap-prof / --trace-gc / --prof-process）+ parsers `node-cpuprofile.ts` / `node-gc.ts` | Node 工具 |
| Node：`api/node.ts`：`NodeProfiler`（parseCpuProfile / parseGcLog / cdpCpuProfile / cdpHeapSnapshot / launch） | 高层 API |
| JsDebug 客户端实现 `PerfCapable.resolvePerfTarget`（CDP 端点） | 协议联动 |
| 集成测试：Go fixture（`tests/e2e/fixtures/go/` 开启 pprof）验证 pprof 全链路；Python/Node 真实进程验证 py-spy / CDP | 测试 |

**验收**：对 Go 进程（开 pprof 端点）可完成 `go.cpu()` / `go.goroutine()`；Python 进程可 `python.dump()`；Node 进程可 `node.cdpCpuProfile()`，均产出统一模型。

## 5. Phase 3 — 原生与系统工具链（P1/P2 能力，依赖平台）

**目标**：原生目标（C/C++/Rust）与系统级工具的 CPU 与内存分析能力。

| 任务 | 产物 |
|------|------|
| `capability.ts` 扩展：`perf_event_paranoid` 读取 + 试运行探测 | perf 能力探测 |
| `tools/perf.ts`：`perf stat` / `record` / `report --stdio` / `--folded` 封装 | perf 工具 |
| parsers：`perf-stat` / `perf-report`（含 folded 解析） | 解析器 + fixture 测试 |
| `api/cpu.ts`：`CpuProfiler`（stat / profile / foldedStacks / top） | 高层 API |
| `tools/valgrind.ts` + parsers `callgrind.ts` / `massif.ts`；`api/memory.ts`：`MemoryAnalyzer`（massif / heaptrack / gperftoolsHeap / memcheck） | 原生内存工具 |
| `tools/syscall.ts` + parser `strace-summary.ts`；`api/syscall.ts`：`SyscallTracer`（summary / librarySummary / trace） | 系统调用工具 |
| LLDB 客户端实现 `PerfCapable.resolvePerfTarget`（native 目标） | 协议联动 |
| 与调试协同：JDWP suspend 后采样（保证符号稳定） | 集成点 |
| 集成测试：Linux 环境对真实进程执行 `perf stat` / `valgrind massif`（无权限则标记 skip） | 测试 |

**验收**：`cpu.profile()` 产出 hotSpots 与折叠栈数据；原生目标 `memory.massif()` 可用；无权限环境给出明确建议而非崩溃。

## 6. Phase 4 — 组合 API + CLI + SDK 收口

**目标**：交付面向用户的完整能力，跨 runtime 组合 API 就绪。

| 任务 | 产物 |
|------|------|
| `compose/checkup.ts`：`performanceCheckup` + 规则引擎（Finding，按 runtime 分发） | 组合 API |
| `compose/cpu-profile.ts` / `heap-diff.ts` / `memory-profile.ts` / `gc-analysis.ts` / `hang.ts` | 组合 API |
| `report.ts`：markdown / json 报告渲染与落盘 | 报告 |
| SDK：`Debugger.perf` 访问器 + `createPerfAnalyzer` 导出 + `./perf` 包导出 + Presets.perf | SDK 集成 |
| CLI：`dap perf` 命令组（probe/cpu/stat/memory/gc/checkup/diff/hang + 各语言专属命令） | CLI 集成 |
| 端到端测试：`dap perf checkup --pid <real>` 对 JVM / Go / Python / Node 进程各执行一次，断言 sections 完整 | 测试 |

**验收**：CLI 与 SDK 双入口均可完成一次完整性能体检（任意受支持 runtime），报告含 findings 结论。

## 7. 测试策略

### 7.1 单元测试（`src/perf/__tests__/`）

| 模块 | 测试方式 |
|------|---------|
| `runner.test.ts` | mock `spawn`（success / non-zero / timeout / maxOutputBytes / validateArgs 拒绝 shell 元字符） |
| `target.test.ts` | mock `ProcessDiscoverer`（findProcessByPort / findProcessByName / 多结果 / 运行时识别） |
| `registry.test.ts` | register / duplicate / get / unregister 语义 |
| parsers 各文件 | 真实工具输出的 fixture 文本（jmap / jstack / jstat / pprof / py-spy / trace-gc / callgrind / massif / strace，含 Windows/Linux 变体、异常格式） |
| `tools/jdk.test.ts` | java.home 推导、PATH 降级、版本不匹配警告 |
| `tools/go-pprof.test.ts` | 端点探测、HTTP 超时、pprof 文本解析 |
| `compose/checkup.test.ts` | 组装各 runtime mock 结果，断言 Finding 规则触发与工具链分发 |
| `compose/hang.test.ts` | 构造死锁/阻塞/自旋三组 mock dump，断言 verdict（jvm / go / python 变体） |

### 7.2 集成测试（真实运行时）

复用现有 fixtures，新增 `tests/e2e/scenarios/perf/`：

```text
tests/e2e/scenarios/perf/
├── index.ts
├── jdk-discovery.test.ts      # jps 发现 + target 解析
├── heap.test.ts               # jmap -heap / -histo / -dump
├── threads.test.ts            # jstack 转储 + 死锁 fixture
├── gc.test.ts                 # jstat 采样
├── go-pprof.test.ts           # Go fixture 开 pprof 端点：cpu / heap / goroutine
├── python.test.ts             # py-spy dump / record（Linux/macOS）
└── node.test.ts               # CDP Profiler 采样 / --trace-gc 日志解析
```

环境要求：JDK 17+（`JAVA_HOME`）、Go 1.21+（`go tool pprof`）、Python 3.8+（py-spy 按平台跳过）、Node 18+。fixture 进程以普通模式启动即可（jmap 走 Attach，Go/Node 走 HTTP/CDP，均不依赖调试端口）。

### 7.3 端到端测试

`dap perf checkup` 对 JVM / Go / Python / Node 真实进程各执行一次，断言报告 JSON 的 sections（process/memory/threads/gc/cpu）按 runtime 正确填充；CLI 退出码符合约定。

### 7.4 无权限/降级场景测试

- 模拟 perf 不可用：断言 checkup 跳过 cpu 段并输出 `suggestions`
- 模拟远程目标：断言给出远程主机提示；Go/Node HTTP 类不受影响
- 模拟 Go 未开 pprof 端点：断言给出 `net/http/pprof` 引导建议
- 模拟非 JVM 目标：断言 heap/threads/gc 段标记 n/a（`TargetNotJvm`）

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

## 9. 里程碑建议

| 里程碑 | 范围 | 验证 |
|--------|------|------|
| M1 | Phase 0 + Phase 1 | `npm run test` + JDK 集成测试通过 |
| M2 | Phase 2 | Go/Python/Node 三个运行时工具链可用（含远程 HTTP/CDP） |
| M3 | Phase 3 | Linux perf / valgrind 采样可用，无权限场景降级正常 |
| M4 | Phase 4 | `dap perf checkup` 多 runtime E2E 通过，SDK 示例可用 |

每个里程碑完成时同步更新本目录文档与 `docs/命令速查.md`、`README.md` 的功能清单。
