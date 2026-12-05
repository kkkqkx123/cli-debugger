# 测试体系改进进度与剩余任务

> 更新日期：2026-12-05
> 范围：`main` 分支测试健康修复与覆盖率提升（分两批完成，未提交）

## 一、总体成果

| 指标 | 初始基线 | 第一批后 | 第二批后（当前） |
|------|---------|---------|----------------|
| 单元测试文件 | 127 | 138 | **142** |
| 单元测试用例 | 1336 通过 / 2 失败 | 1490 通过 / 2 skipped | **1569 通过 / 2 skipped，0 失败** |
| 语句覆盖率 | 55.89%* | 59.42% | **61.67%** |
| 分支覆盖率 | 43.1%* | 45.87% | **48.19%** |
| 函数覆盖率 | 57.7%* | 62.13% | **64.13%** |
| 全量覆盖率报告 | 无法生成 | 正常 | **正常 + 阈值卡点** |

\* 初始基线为排除 `jmx.test.ts` 后的实测值（该文件当时破坏覆盖率报告生成）。

## 二、已完成的修改

### 第一批（测试健康修复 + 核心链路）

1. **`src/perf/jmx/__tests__/jmx.test.ts`**
   - 2 个真实连接本地 RMI 的 live 用例改为 `DEBUGGER_JMX_LIVE=1` 环境变量门禁；
   - 默认跳过且不再 spawn JVM 子进程，修复 `npm run test:coverage` 静默丢失报告的问题；
   - 符合 `tests/README.md` "单元测试 mock 网络与子进程" 约定。
2. **`vitest.config.ts`**
   - 新增 `coverage.thresholds`（statements 55 / branches 42 / functions 56 / lines 55），锁现状防倒退；
   - 新增 `json-summary` reporter，供 CI 消费趋势数据。
3. **新增测试文件（第一批，约 175 用例）**

| 测试文件 | 覆盖目标 | 方法 |
|---|---|---|
| `src/protocol/jdwp/__tests__/client-commands.test.ts` | jdwp/client.ts 主链路（原 15%） | 本地伪 JVM TCP server，逐包驱动 |
| `src/cdp/__tests__/transport.test.ts` | cdp/transport.ts（原 0%） | 本地 http+ws server 模拟 inspector |
| `src/perf/compose/__tests__/rules.test.ts`、`cpu-diff.test.ts`、`heap-diff.test.ts`、`trace-analysis.test.ts` | compose 组合器（原 21%） | 纯函数直测 + vi.mock |
| `src/cli/commands/__tests__/breakpoints.test.ts`、`execution.test.ts` | CLI 断点/执行命令（原 13%） | commander parseAsync + mock context |
| `src/platform/__tests__/process-unix.test.ts` | platform 进程发现（原 8%） | mock child_process |
| `src/perf/profilers/__tests__/language-profilers.test.ts` | 4 语言 profiler 校验 + memory 解析 | remote target 校验分支 |
| `src/protocol/__tests__/errors.test.ts` | errors.ts 错误模型 | 映射表全覆盖 |

### 第二批（本轮）

| 测试文件 | 用例 | 覆盖目标 | 方法 |
|---|---|---|---|
| `src/protocol/js-debug/__tests__/cdp-client.test.ts` | 36 | **js-debug/cdp-client.ts（1024 行，原零同名测试）**：连接生命周期、entry-pause 策略、paused/stack 映射、stop 事件分类、断点管理（含 hit-count 与客户端条件自动 resume）、变量/eval/expandVariable、跨域输出去重 | 本地伪 CDP inspector（http+ws server，支持 error 响应传递） |
| `src/perf/runners/__tests__/daemon-runner.test.ts` | 16 | daemon-runner.ts：run/runAsync（cancel→exit 130）、watch 轮询循环（去重/排序/alerts/degradations/取消/服务端原因/清理容错）、resolveTarget/pullArtifact/readFile | mock IPC client |
| `src/perf/compose/__tests__/lock.test.ts` | 15 | lock.ts 五条工具选择分支（jstack/async-profiler/helgrind/drd/perf-lock）与 finding 规则 | vi.mock ThreadDumper/NativeProfiler/JvmProfiler |
| `src/perf/compose/__tests__/gc-memory-compose.test.ts` | 14 | gc-analysis.ts 与 memory-profile.ts：provider 委托、jstatd/JMX 分支、trace-gc 校验、jmap 回退、HEAP_USED_HIGH、massif 包装 | vi.mock resolveRuntimeProvider 与分析器 |

### 过程中发现并记录的问题

1. **源码潜在缺陷（未修改源码，测试已注明）**：
   - `src/protocol/errors.ts`：`JDWPErrorCodes.NOT_FOUND` 与 `INVALID_SLOT` 数值同为 35，`mapJDWPError` 先命中 INVALID_SLOT 分支；
   - `src/protocol/js-debug/cdp-client.ts`：`disableBreakpoint()` 清空 `cdpId` 后，`enableBreakpoint()` 无法重建 CDP 断点，而是退化为激活 exception filter（标志位翻转但断点实际失效）。
2. **工程教训**：`vi.clearAllMocks()` 不清除 `mockRejectedValue` 实现，导致用例间 mock 泄漏——CLI 命令测试必须用 `vi.resetAllMocks()` 并显式重设默认实现。

## 三、剩余任务（按优先级）

1. **`src/cli/commands/perf/legacy.ts`（1257 行，全项目最大文件，仍无测试）**
   - 建议：按 `breakpoints.test.ts` 模式 mock `CliContext` + perf 域入口，先覆盖命令注册与参数解析，再逐子命令补数据路径。
2. **`src/perf/compose/` 其余文件**：`hang.ts`（199 行）、`cpu-profile.ts`（197 行）、`gc-analysis`/`memory-profile` 的 trace-gc 日志解析路径、`jfr-analysis.ts`、`io.ts`、`trace-analysis` 的文件路径分支、`checkup/collect.ts`（99 行未覆盖）。
3. **`src/perf/tools/`（20.6% → 需补齐）**：`dotnet.ts`、`php.ts`、`ruby.ts`、`python.ts` 等工具运行器的"命令不存在 / 非零退出码 / 输出为空 / 超时"四类失败矩阵，可抽公共测试 helper。
4. **`src/perf/profilers/` 采样路径**：`jvm.ts`（157 行未覆盖）、`node.ts`、`dotnet.ts` 等，沿 `runtime-profilers.test.ts` 的 mock transport 模式补齐。
5. **`src/protocol/dlv/rpc.ts`（10%）、`dap/transport.ts`（22%）**：RPC 往返与 DAP 传输边界。
6. **覆盖率门槛上调**：当前 thresholds（statements 55 / branches 42）已落后于现状（61.67% / 48.19%），建议上调至 statements 60 / branches 46，随收割进度逐步收紧。
7. **E2E 补充**：daemon-e2e 扩充 perf watch 事件跨进程 await 语义；CI 中将 `npm test` 与 `npm run test:e2e`（js/python 场景可跑）拆为独立 job。

## 四、第三批（2026-12-05，本节之前为 a81f4 批次）

针对第三节剩余任务 1–6 的收割成果：

| 新测试文件 | 用例 | 覆盖目标（前 → 后） | 方法 |
|---|---|---|---|
| `src/perf/compose/__tests__/hang.test.ts` | 12 | hang.ts 0% → 全覆盖 | mock threads/go/python/jvm，5 类 verdict + JVM off-CPU 改判 |
| `src/perf/compose/__tests__/io.test.ts` | 8 | io.ts 0% → 全覆盖 | mock analysis/system，IO_WAIT_HIGH 阈值 |
| `src/perf/compose/__tests__/jfr-analysis.test.ts` | 17 | jfr-analysis.ts 0% → 全覆盖 | mock profilers/jvm，5 类 finding + include 过滤 |
| `src/perf/compose/__tests__/cpu-profile.test.ts` | 17 | cpu-profile.ts 回退链补齐 | mock runtime/profilers/native，符号化成功/降级 |
| `src/perf/compose/__tests__/baseline.test.ts` | 9 | baseline.ts 0% → 全覆盖 | mock checkup/fs/cpu-diff |
| `src/perf/compose/checkup/__tests__/collect.test.ts` | 21 | collect.ts 13% → 全覆盖 | mock 分析器群，provider 三态 × 4 能力 |
| `src/protocol/dlv/__tests__/rpc.test.ts`（重写） | 30 | dlv/rpc.ts 10% → 全覆盖 | hoisted mock node:net，错误映射表全分支（原 doMock 未生效仅浅覆盖） |
| `src/protocol/dap/__tests__/transport.test.ts` | 24 | dap/transport.ts 22% → 全覆盖 | fake socket + Content-Length 半包/粘包边界 |
| `src/perf/tools/__tests__/python-tools.test.ts` | 23 | tools/python.ts 10% → 全覆盖 | mock capability/proc/runner/fs |
| `src/perf/tools/__tests__/php-tools.test.ts` | 21 | tools/php.ts 14% → 大幅覆盖 | mock capability/ptrace/runner/fs |
| `src/perf/tools/__tests__/perf-valgrind-syscall.test.ts` | 33 | perf.ts 0%、valgrind/syscall 补齐 | mock capability/proc/runner/fs，四类失败矩阵 |
| `src/perf/profilers/__tests__/node-profiler.test.ts` | 24 | profilers/node.ts 5% → 大幅覆盖 | mock CdpTransport/parsers/tools |
| `src/perf/profilers/__tests__/jvm-profiler.test.ts` | 20 | profilers/jvm.ts 1% → 大幅覆盖 | mock jfr/async-profiler/jdk/remote |
| `src/cli/commands/perf/__tests__/legacy.test.ts` | 23 | legacy.ts 0% → 注册+校验+分发 | partial mock shared + exitOverride + process.exit spy |

过程修复（a81f4 批次遗留，未改动源码逻辑）：

1. **typecheck 修复**：`client-commands.test.ts`、`cdp-client.test.ts`、`errors.test.ts`、`cdp/transport.test.ts`、`gc-memory-compose.test.ts`、`cpu-diff.test.ts` 中的 noUncheckedIndexedAccess 空值断言、错误导入路径与 `vi.mocked` 类型问题——`npm run typecheck` 从失败恢复为全绿。
2. **源码竞态修复**（`rpc.ts` / `dap/transport.ts`）：connect 失败（error / timeout）后，排队的 `socket.connect` 回调仍会把 `connected` 置 true，导致后续请求写入已销毁的 socket。修复方式：connect Promise 内引入 `settled` 标志，失败路径统一清理（removeAllListeners + destroy + socket 置 null），成功回调在 settled 后直接忽略；error 路径补齐了原本缺失的 socket destroy。对应测试断言已由"记录该竞态"改为验证失败后 `isConnected()` 保持 false。
3. **覆盖率门槛上调**：thresholds 由 (55/42/56/55) 上调至 **(65/52/66/65)**，对应实测 67.32% / 54.62% / 68.41% / 67.69%。

## 五、验证命令

```bash
npm test                  # 全量单测（156 文件 / 1883 用例，确定性）
npm run test:coverage     # 覆盖率报告（thresholds 卡点 + json-summary）
DEBUGGER_JMX_LIVE=1 npm run test:coverage   # 含 JMX live 集成用例（需 JDK + 可用 RMI 环境）
npm run test:e2e          # e2e（工具链缺失场景自动跳过）
```
