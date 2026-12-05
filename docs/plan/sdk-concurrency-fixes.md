# SDK 并发控制修复：任务清单与修改方案

> 依据提交 `update sdk p1-p2`（`1f4527c`）的并发控制分析结论制定。
> P0 建立的并发骨架（单一事件泵、baseline 等待、服务端缓冲回放、await 串行化、超时错峰）设计合理且保留；
> 本方案只针对分析中确认的缺陷做**增量修复**，不改变既有 API 签名的兼容性。

---

## 1. 问题清单（分析结论）

| 编号 | 严重度 | 问题 | 位置 |
|---|---|---|---|
| C1 | 高 | daemon 模式 `since` 映射 bug：默认（未传）落入 `"since"`，与设计文档"默认 = new"不符，且副作用是使用共享服务端游标 | `src/sdk/debugger.ts:617-618` |
| C2 | 高 | 多消费者竞争：非显式 `afterSeq` 时使用 per-session 共享 `awaitCursors`，同一会话上多个 `waitForStop` 互相吞事件 | `src/daemon/server.ts:673,678` |
| C3 | 高 | 中止后悬挂 await：`raceWithAbort` 不取消服务端等待；`timeout<=0` 映射 24h，配合 `withAwaitLock` 串行化会阻塞同会话后续所有等待；错误被吞成 `null` | `src/sdk/debugger.ts:616,629,1802` |
| C4 | 中 | 本地模式 continue→waitForStop 竞态窗口：baseline 在 `waitForStop` 调用时才取，事件若在 `continue()` 与 `waitForStop()` 之间被轮询派发则被 `"new"` 语义错过 | `src/sdk/events.ts:199` |
| C5 | 中 | logpoint 并发缺陷：命中会唤醒 `waitForStop` 等待者随后自动 continue（TOCTOU）；handler fire-and-forget 无互斥，多线程并发 `evaluate` 读错线程；同一位置多 logpoint 双重 continue；断点返回与监听注册之间存在丢失命中窗口 | `src/sdk/debugger.ts:1047-1110` |
| C6 | 低 | daemon `await` 把 `timeoutMs=0` 变 30s（`0 || 30000`） | `src/daemon/server.ts:657` |
| C7 | 低 | `switchSession` 硬编码 `_state="paused"`；切换窗口内旧轮询的 in-flight 事件被丢弃 | `src/sdk/debugger.ts:1560-1563` |

## 2. 修复任务清单

### T1（修 C1+C2+C4-daemon 部分）：显式水位替代共享游标

- `Debugger` 新增 `captureStopWatermark()`：在**恢复/可能引起停止的操作**（`continue` / `pause` / `stepInto` / `stepOver` / `stepOut` / `breakpoint`）发出前捕获事件水位：
  - daemon 模式：`daemon.latestSeq(sessionId)`（失败回退 `null`）。
  - 本地模式：`_events.stopSequenceValue`。
- `waitForStop()` 调用时**消费一次性水位** `consumeStopWatermark()`：
  - daemon：以显式 `afterSeq = watermark`、`mode="since"` 等待 —— 服务端缓冲会立即回放水位之后的 stop（含 continue→wait 窗口内已入缓冲的事件），不再读共享 `awaitCursors`（修 C2），也不再依赖错误映射（修 C1）。
  - 本地：水位作为 `waitForStop` 的 `baseline` 传入事件系统（修 C4-daemon 之外的窗口）。
- `since:"new"`（显式）保持严格语义：不使用水位。
- `since:"all"`：保持"返回最近缓冲 stop"，服务端补齐 `"all"` 语义（见 T5）。
- 多次恢复操作连发时水位被覆盖（取最新），符合"等待下一次停止"的意图。

### T2（修 C4-本地部分）：本地 baseline 贯通

- `DebuggerEventEmitter.waitForStop` 新增内部选项 `baseline?: number`：存在时以它为等待基线，而非调用时的 `stopSequence`。
- 与 T1 的水位捕获配合：`continue()` 捕获 → 事件在 `continue` 返回与 `waitForStop` 调用之间被 `pollLoop` 派发（序号 > 水位）→ `waitForStop` 用水位基线仍能正确等到/立即匹配。

### T3（修 C3）：可取消的 daemon await

- `DaemonClient.request` 支持 `AbortSignal`（第 5 参）：abort 时本地立即以 `null` 完成、清理 pending 与定时器，服务端后续响应因 id 不在 pending 中被忽略。
- 新增协议命令 `awaitCancel`（`DaemonCommands`）。
- 服务端：per-session 记录活动 await 的 `AbortController`；`awaitCancel` 时 abort；`EventBuffer.waitForStop` 支持 signal 提前返回 `null`。
- `DaemonClient.awaitStop` 透传 signal，并在 abort 时发送 `awaitCancel`（尽力而为）。
- SDK `waitForStopViaDaemon` 直接透传 `options.signal`，删除 `raceWithAbort`：
  - 错误不再被吞成 `null`（区分超时与连接故障）；
  - abort 会真正取消服务端等待并释放 `withAwaitLock`，24h 悬挂不再阻塞同会话。

### T4（修 C5）：日志点并发加固

- **注册顺序**：`addLogpoint` 先注册 `breakpoint` 监听、再设置断点；`setBreakpoint` 失败时注销监听后抛错 —— 消除丢失命中窗口。
- **串行化**：`Debugger` 维护 `_logpointChain`（promise 链），命中处理（evaluate → 渲染 → continue）全部串行，消除并发 evaluate 读错线程。
- **防双重 continue**：链内 continue 前检查 `_state === "paused"`，目标已恢复则跳过。
- **对 waitForStop 透明**：`Debugger.waitForStop` 返回前过滤"logpoint 命中"事件（本地与 daemon 的 since 模式路径都过滤），遇到 logpoint 命中继续等待下一个真正的 stop —— logpoint 命中不再伪装成用户可见停止，消除 TOCTOU。
  - 识别规则：事件 `type === "breakpoint"` 且 location 与某个活动 logpoint 一致。
  - `since:"all"` 例外：语义是"查看最近停止"，不做过滤。

### T5（修 C6）：服务端 timeout 解析

- `await` 命令的 `timeoutMs` 解析改为：缺省 30000；显式 `0` 表示"仅检查缓冲、立即返回"；负数/NaN 回退 30000。

### T6（修 C7 部分）：switchSession 状态

- daemon 分支依据 `meta.activeThreadId` 判断：有活动线程 → `paused`，否则 → `running`，替换硬编码。
- 切换窗口丢事件：daemon 模式事件有持久缓冲（`replayEvents` 可回放），记录为已知限制，不在此修复。

### T7：回归测试与验证

- 新增 `src/sdk/__tests__/concurrency.test.ts`：
  1. 本地模式 continue→waitForStop 窗口竞态（事件先于等待到达不丢）。
  2. logpoint 命中被 `waitForStop` 过滤，继续等到下一个真 stop。
  3. 同位置双 logpoint 只触发一次 continue。
  4. daemon 模式 `waitForStop` 使用显式 `afterSeq`（latestSeq 捕获）。
  5. `addLogpoint` 在断点设置失败时注销监听。
- `src/daemon/__tests__/eventBuffer.test.ts`：`waitForStop` 的 signal 取消。
- 验证命令：`npm run typecheck`、`npm run lint`、`npx vitest run src/sdk src/daemon`、`npm test`。

## 3. 行为变更说明（需知悉）

- `waitForStop` 默认语义从"严格只等调用之后的 stop"调整为"以最近一次恢复操作的水位为基线"——这正是文档示例 `await dbg.continue(); await dbg.waitForStop()` 直觉期望的行为。显式传 `since:"new"` 可获得旧的严格语义。
- daemon `awaitStop(timeoutMs=0)` 现在表示"立即检查"，不再是 30s。
- SDK 等待被 abort 时服务端等待被取消，不再遗留悬挂占位。

## 4. 不做项

- 不升级 daemon 协议版本号（`awaitCancel` 为新增命令，向后兼容）。
- 不在 `since:"all"` 路径过滤 logpoint 命中。
- 不处理 switchSession 切换窗口的事件丢失（daemon 有持久缓冲兜底）。
