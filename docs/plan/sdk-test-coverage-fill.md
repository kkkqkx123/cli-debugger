# SDK 测试覆盖补充计划

> 依据：2026-12-12 覆盖率基线（`npm run test:coverage` + `pytest --cov`）。
> 基线：全仓 statements 69.1% / branches 55.7%；`src/sdk` 73.0% / 60.7%，其中 `src/sdk/perf` 仅 42.4%；Python 客户端 86%。
> 目标：补齐公开 API 的未验证路径，将 `src/sdk/perf` 提升至 90%+，`src/sdk` 整体提升至 85%+，Python 客户端提升至 95%+。

## 任务清单

### P0 — sdk/perf 门面（当前 42.4%，纯逻辑可离线 mock）

| # | 缺口 | 方案 | 新增/修改文件 |
|---|------|------|--------------|
| 1 | `PerfConfigBuilder` 17 个 setter 全未测（config.ts 21.95%） | 参数化用例逐 setter 断言；`preset()` 叠加优先级（用户值不被 preset 覆盖）；`build()` 走 Zod 校验 | `src/sdk/perf/__tests__/perf-config-builder.test.ts` |
| 2 | `cpuBelow`/`noDeadlock`/`heapGrowth` 轮询引擎未测（assert.ts 23.63%） | 假 `PerfClient`（stub `analyzer.system.snapshot` / `threads.dump` / `heap.summary`）+ 真实极短超时；覆盖成功、超时抛 `PerfAssertionError`、轮询重试三态 | `src/sdk/perf/__tests__/perf-assert-engine.test.ts` |
| 3 | `resolvePerfTarget` 对象输入分支未测（target.ts 154-253） | 数字 PID / 端点字符串 / 名称字符串 / pid / port / endpoint / jmxEndpoint / name 对象 / hint 回退 / 空串抛 `PerfError` | `src/sdk/perf/__tests__/perf-target-resolve.test.ts` |
| 4 | `PerfClient` 组合门面方法未测（client.ts 452-607） | spy `analyzer.compose` 各方法验证转发与 profile 事件；`watch()` 对 SSH runner 抛 `unsupported_platform`；`runDoctor`/`diagnose` mock 依赖；`pushFoldedStacks`/`pushPyroscope`/`pushPprofFile` mock push 模块 | `src/sdk/perf/__tests__/perf-client-workflows.test.ts` |
| 5 | `createPerfQuery`/`createPerfFormat`/`PerfEventEmitter` 剩余分支 | `filterHotspots`（string/RegExp/top）、`summarizeMemory`、`filterStacks` RegExp；format 全部 8 方法；emitter `once`/`off`/`emitAlert`/`emitPoint`/`emitError`（无监听不抛） | `src/sdk/perf/__tests__/perf-query-format.test.ts` |

### P1 — debugger.ts 核心类（69.3%/55.0%）

| # | 缺口 | 方案 | 新增/修改文件 |
|---|------|------|--------------|
| 6 | `restart()` 完全未测（1998-2031） | 复用 `debugger.test.ts` 的 MockSessionManager 模式；覆盖 attach 配置重启、launch 选项重启（含 daemon 分支跳过本地 target）、无 launch/attach 时按原配置重启 | `src/sdk/__tests__/debugger-restart.test.ts` |
| 7 | watch poll 体未执行（2090-2102、2136-2147） | `watchVariable`：locals 值变化触发回调、无线程跳过、变量缺失跳过、poll 异常被吞；`watchExpression`：eval 结果 JSON 序列化变化触发、不支持 eval 协议抛 `CommandError`、poll 异常被吞 | `src/sdk/__tests__/debugger-watch.test.ts` |
| 8 | 扩展能力协商 throw 分支（1515-1519、1540-1543、1583-1586、1623-1630、1646-1656、1672-1686、1693-1716） | 用缺少扩展能力的 client 断言 `evaluate`/`expand`/`getTypeInfo`/`getSymbol`/`enableBreakpoint`/`disableBreakpoint` 抛 `ErrorCodes.UnsupportedCommand`；用完整 client 验证 `expand`/`getTargetMetadata`/`getThreadBatchInfo`/`getTypeInfo`/`getSymbol` 成功路径与双签名兼容 | `src/sdk/__tests__/debugger-extended.test.ts` |
| 9 | `stepInto`/`stepOver`/`stepOut`（1125-1158）、`resolveThreadId` 数字/threads 回退（969-977）、`stop()` 双路径（2048-2052）、`perfAsync()`（1847-1867） | 断言三个 step 返回 AutoContext；无 activeThread 时回退到 `threads()[0]`；stop 走 `closeSession` 与 `removeSession` 两条路径；`perfAsync` 复用同一 client 且带 sessionId | `src/sdk/__tests__/debugger-extended.test.ts` |

### P1 — Python 客户端（facade 77%、client 81%）

| # | 缺口 | 方案 | 新增/修改文件 |
|---|------|------|--------------|
| 10 | facade 门面方法大量未测 | 复用 `FakeDaemon`：覆盖 `launch`/`attach` 会话采纳边界、inspection/execution/breakpoint 各方法 session 注入、`close()` 最佳努力清理、`connect_timeout_ms` 分支 | `clients/python/tests/test_facade_units.py` |
| 11 | client 错误路径与便利命令未测 | FakeDaemon 注入错误/超时/畸形响应：`_settle` 三分支、请求超时、`_send_frame` OSError、连接关闭后请求、reader 收尾；便利命令（ping/status/shutdown/sessions/state/latest_seq/events/wait_for_event/output/invoke 等）逐个断言 command 名 | `clients/python/tests/test_client_errors.py` |

### P2 — 次要缺口

| # | 缺口 | 方案 | 新增/修改文件 |
|---|------|------|--------------|
| 12 | `OutputCollector.pushEvent` 事件形态、容量裁剪、跨源去重、`snapshot`/`clear`/`summary` | string/array/`{text}`/`{output}`/`category:"stderr"` 形态；capacity 裁剪取最新；1s 去重窗口跨源抑制 | `src/sdk/__tests__/output-collector.test.ts` |
| 13 | `launch.ts` 错误分支与 launchArgs | 协议检测失败、缺 program、远程 host launch 拒绝、args→launchArgs、attach 缺 protocol、pid 非法/非 lldb、lldb attach 缺 target | `src/sdk/__tests__/launch-options.test.ts` |
| 14 | `DebuggerEventEmitter` 快速路径与 abort | `waitForStopWithSeq(since:"all")`、baseline 快速返回、AbortSignal 立即中止 | `src/sdk/__tests__/events-wait.test.ts` |
| 15 | `DebuggerGroup` 构造函数 initial 参数 | 在现有测试文件追加用例 | `src/sdk/__tests__/group.test.ts`（修改） |

## 验证方式

```bash
npm run test:coverage        # TS 全量单测 + 覆盖率
npm run typecheck            # 类型检查
python3 -m pytest clients/python/tests --cov=cli_debugger_daemon  # Python 覆盖率
```

## 约束

- 测试代码全英文（AGENTS.md 语言规范）；不改动任何生产代码，仅新增测试。
- mock 模式沿用现有约定：TS 用 `vi.hoisted` + `vi.mock("../../session/manager.js")`；Python 用 `FakeDaemon`（socketpair）。
- 不把 e2e/daemon-e2e 纳入本次范围（依赖工具链）。

## 实施结果（2026-12-12）

全部任务已完成并验证通过：

| 指标 | 基线 | 实施后 |
|---|---|---|
| `src/sdk` 语句 / 分支覆盖 | 73.0% / 60.7% | **92.1% / 81.8%** |
| `src/sdk/perf` 语句覆盖 | 42.4% | **84.9%** |
| Python 客户端语句覆盖 | 86% | **96%**（facade 99%、client 97%） |
| TS 全量单测 | — | 185 文件 / 2192 用例全部通过 |
| Python 全量单测 | — | 107 用例通过（2 个 e2e skip 维持原状） |
| `npm run typecheck` / `npm run lint` | — | 通过 |

新增测试文件 13 个、修改 1 个（`group.test.ts` 追加构造函数用例）。实施中修正了计划里的两处假设：
- `resolvePerfTarget` 的 `{ jmxEndpoint }` 对象因 `isHint` 判定恒走 hint 路径（对应分支为死代码），测试按 hint 语义断言；
- `APIError.code` 的断言应使用字符串形式（如 `"debugger.unsupported_command"`）而非数字错误码。

