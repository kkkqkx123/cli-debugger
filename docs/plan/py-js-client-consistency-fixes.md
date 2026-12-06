# py-debug 与 js-debug 一致性修复计划

> 状态：P0 已完成（2026-12-06）；后续任务 T7（jdwp 事件队列对齐）已完成（2026-12-06）；其余 P1/结构重构项引用既有重构计划，本次不执行。

## 背景

对 `src/protocol/py-debug/`（DAP 路线）与 `src/protocol/js-debug/`（CDP 路线）的实现对比分析发现：统一 `DebugProtocol` 接口与协议注册表的架构合理，两条协议路线各自的技术选型（Python 走 debugpy/DAP 适配器、JS 直连 Node inspector CDP）正确，但两条实现路线独立演化产生了若干行为漂移与重复代码。本计划记录修复任务、方案与验收标准。

## 问题与修复任务

### T1（P0）hitCount → hitCondition 语义错误（疑似真实 bug）

**问题**：`BaseDAPClient.setBreakpoint` 把 `hitCount: 3` 转成裸字符串 `"3"` 传给 DAP `hitCondition`。DAP 规范中 `hitCondition` 是表达式（VS Code 语义 `=N` 为精确第 N 次、`>=N` 为从第 N 次起每次命中），裸数字在 debugpy 中按表达式求值恒为 truthy，很可能退化为"每次命中都停"。而 js-debug 侧输出 `=N`（`cdp-client.ts` 的 `breakpoints()`），两侧语义不一致。

**方案**：DAP 侧统一映射为 `=${n}`（精确第 N 次命中），并在 `setBreakpoint` JSDoc 标注语义。

**修改文件**：
- `src/protocol/dap/client.ts`（`setBreakpoint` 的 `hitCondition` 构造）
- `src/protocol/dap/__tests__/hit-count.test.ts`（断言 `"3"` → `"=3"`、`"2"` → `"=2"`）

### T2（P0）事件泵实现逐字重复

**问题**：`BaseDAPClient`（dap/client.ts）与 `CdpDebugClient`（cdp-client.ts）各自复制了一份完全相同的事件机制（有界队列 + waiter 唤醒 + push consumer + `waitForStopEvent` 过滤回放），约 150 行重复。

**方案**：抽取共享 `EventChannel`（`src/protocol/events.ts`），两个客户端组合复用；公共 API（`waitForEvent`/`waitForStopEvent`/`drainEvents`/`setEventHandler`）签名不变，`daemon/`（`setEventHandler`/`drainEvents` 消费方）无需修改。顺带清理死字段 `eventQueueLocked`。

**修改文件**：
- `src/protocol/events.ts`（新增）
- `src/protocol/__tests__/events.test.ts`（新增单测）
- `src/protocol/dap/client.ts`、`src/protocol/js-debug/cdp-client.ts`（委托改造）

**行为保持不变项**：队列上限 1000、丢弃最旧事件、stop 类型集合（breakpoint/step/pause/exception/stopped/terminated）、skipped 事件按原序回放且回放不唤醒 waiter、consumer 模式下事件不进队列且 consumer 异常被吞掉。

### T3（P0）CDP 异常断点移除粒度错误

**问题**：js-debug 的 `removeBreakpoint`/`disableBreakpoint` 对 exception 断点直接清空全部异常过滤器（`exceptionBreakpoints.clear()`），移除一个会误清其它异常断点；DAP 侧是按 filter 精确重同步。

**方案**：`InternalBreakpoint` 增加 `exceptionFilter?: "all" | "uncaught"` 字段，异常过滤器集合改为从 `breakpointMap` 中所有 **enabled** 的 exception 断点推导（`collectExceptionFilters`），删除独立的 `exceptionBreakpoints` Set。移除/禁用一个 exception 断点只影响它自己的 filter；同 filter 多断点时保留到最后一个移除；`all` 优先于 `uncaught`。

**修改文件**：
- `src/protocol/js-debug/cdp-client.ts`
- `src/protocol/js-debug/__tests__/cdp-client.test.ts`（更新两处固化旧行为的断言，新增 disable/enable exception 重同步用例）

### T4（P0）enable/disable 误入异常过滤器分支（已知 quirk 修复）

**问题**：js-debug 的 `disableBreakpoint` 清空普通断点的 `cdpId` 后，`enableBreakpoint` 因 `cdpId` 为空误入 exception-filter 分支，错误地向 adapter 添加 `uncaught` 异常过滤器（原测试注释明确记录了该 quirk）。

**方案**：enable/disable 的分支判断依据从"`cdpId` 是否为空"改为"`exceptionFilter` 是否存在"；普通断点 enable 无条件按 location 重建 CDP 断点。

**修改文件**：同 T3。

### T5（P0）DAPTransport UTF-8 多字节截断风险

**问题**：`DAPTransport.onData` 以字符串拼接缓冲（`rawBuffer += chunk.toString("utf-8")`），TCP chunk 切在 UTF-8 多字节字符中间时产生乱码，导致 JSON 解析失败（中文/emoji 输出经 DAP output 事件可触发）。

**方案**：缓冲改为 `Buffer` 累积，header/body 均在完整字节序列上解码；`Buffer.indexOf` 定位 `\r\n\r\n` 分隔符。

**修改文件**：
- `src/protocol/dap/transport.ts`
- `src/protocol/dap/__tests__/transport.test.ts`（新增"多字节字符跨 chunk 分割"用例）

### T6（P0）跨协议语义差异文档标注

**问题**：统一接口下，条件断点失败模式跨协议不同（DAP fail-closed：条件求值失败不停；CDP fail-open：求值失败反而停），上层无法感知；js-debug `threads()` 返回合成单线程（Node worker_threads 未建模）、`capabilities()` 为静态表，语义缝隙未标注。

**方案**（文档级修复，有意不做运行时联动）：`capabilities()` 若随 `paused` 状态动态翻转 `supportsStep` 等字段，调用方在连接后立即查询会得到"不支持步进"的误导结果，静态契约更安全。差异改由 JSDoc 与注释说明：
- `src/protocol/base.ts`：`DebugProtocol.setBreakpoint` 增加 JSDoc（condition fail 模式差异、hitCount→`=N` 语义、type 支持度差异）。
- `src/protocol/js-debug/cdp-client.ts`：`threads()`/`capabilities()` 注释标注合成单线程与静态能力表的限制。

## T7（已完成，2026-12-06）jdwp 事件队列对齐

**问题**：`src/protocol/jdwp/client.ts` 维护了一份独立的事件队列实现（`eventQueue`/`eventWaiters`/`eventHandler`，上限 2000），与 T2 抽取的 `EventChannel`（DAP/CDP 已复用）重复，三协议的事件机制再次出现多份实现。

**方案**：`JDWPClient` 改为组合 `new EventChannel(2000)`，`waitForEvent`/`drainEvents`/`setEventHandler`/`enqueueEvent` 全部委托；`stopReader` 断开时调用 `events.reset()` 唤醒等待者（`isConnected` 回调取 `connected && readerStarted`，唤醒后返回 `null`）。删除 `EventWaiter` 类型与 `awaitEvent` 私有方法。

**行为保持不变项**：队列上限 2000、丢弃最旧事件、push consumer 模式事件不进队列且 consumer 异常被吞掉、`waitForEvent` 未连接时抛 `ConnectionClosed`、超时返回 `null`、断开时挂起等待者立即返回 `null`。

**修改文件**：
- `src/protocol/jdwp/client.ts`
- `src/protocol/jdwp/__tests__/client-commands.test.ts`（新增 push consumer 委托用例）

## 后续任务（本次不执行）

- **BaseDAPClient 拆分**（1729 行 → 门面 + session/breakpoints/execution/inspection/evaluation/metadata/extensions 模块）：见 `docs/plan/architecture-refactor-next-phase.md` 任务二。T2 完成后事件泵已抽出，拆分时可直接把 `events` 上下文纳入契约对象。本次不执行的原因：结构性大迁移需独立验证，避免与行为修复混在同一 patch。
- **capabilities 运行时联动**：维持静态契约（理由见 T6），如未来 CLI 需要展示"当前可步进"，建议在 CLI 层结合 `threadState` 判断，而非改动 `capabilities()`。

## 验收标准

- `npm run typecheck`、`npm run lint`、`npm test` 全部通过。
- DAP 侧 `setBreakpoint(..., hitCount=N)` 发送的 `hitCondition` 为 `=N`。
- js-debug 侧：移除/禁用一个 exception 断点不再清空其余过滤器；普通断点 enable 后恢复 CDP 断点而非污染异常过滤器。
- DAPTransport 在多字节字符跨 chunk 时正确重组消息。
- `EventChannel` 行为与原两份实现语义一致（daemon 侧 `setEventHandler`/`drainEvents` 消费方零改动）。
- jdwp 事件队列迁移到 `EventChannel`（上限 2000）后，jdwp 既有事件测试全过、daemon 侧零改动。
