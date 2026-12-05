# SDK 并发加固（第二轮）：任务清单与修改方案

> 依据提交 `update concurrency 2`（`7da7688`）落地后的复审结论制定。
> 第一轮（`sdk-concurrency-fixes.md`，C1-C7 / T1-T7）已全部落地并有回归测试；
> 本方案针对复审中确认的**残留缺口与未覆盖问题**做增量加固，
> 不改变既有 API 签名的兼容性（新增命令向后兼容，不升级协议版本号）。

---

## 1. 问题清单（复审结论）

| 编号 | 严重度 | 问题 | 位置 |
|---|---|---|---|
| C8 | 中 | 服务端 `waitForEvent` / `output` 游标操作 check-then-act 竞态：请求处理是 fire-and-forget 并发（`void handleConnectionMessage`），同连接上两个并发 `waitForEvent` 读到同一游标、返回同一事件并各自推进游标 → SDK 本地轮询重复派发事件、`stopSequence` 虚增、监听器收到重复事件；`output` 并发轮询重复/丢行 | `src/daemon/server.ts:648-664,747-767`（请求入口 `:119`） |
| C9 | 中 | 跨实例 logpoint 命中无全局互斥：`_logpointChain` 只串行化单实例；多个 SDK 实例附着同一 daemon 会话时各自有链，同一 stop 事件被各实例独立消费并各自 continue → 双 continue 复发。daemon 模式下 SDK 的 `_state` 检查缺乏跨进程一致的事实来源 | `src/sdk/debugger.ts:1204-1236` |
| C10 | 中 | 裸 `waitForStop()`（调用前无任何恢复操作，水位为 null）在 daemon 分支落入 `mode="since"` 且无显式 `afterSeq` → 服务端使用共享 `awaitCursors`（第一轮 C2 的共享游标路径仅从"恢复操作→等待"主路径移除） | `src/sdk/debugger.ts:686-687`、`src/daemon/server.ts:708` |
| C11 | 低 | `continueTo` 与同位置 logpoint 冲突：`waitForStop` 的 logpoint 过滤按 location 匹配（`DebugEvent` 不携带断点 id），`continueTo` 设置的临时断点与 logpoint 同位置时命中被误过滤，`continueTo` 等到超时返回 null | `src/sdk/debugger.ts:641-648,1070-1083` |
| C12 | 低 | 生命周期操作无互斥：`Debugger.connect` / `disconnect` / `restart` / `switchSession` 的多步链路可被并发调用交错（`restart` 内部 disconnect→useDaemon→connect 期间另一调用可插入）；daemon `stop()` 关闭全部会话期间并发的 `debug`/`attach` 请求可能创建出随即被误清的会话 | `src/sdk/debugger.ts:459-529,1667-1745`、`src/daemon/server.ts:130-165,514-581` |
| C13 | 低 | T6 残留：`switchSession` 本地分支仍硬编码 `_state="paused"`（daemon 分支已按 `activeThreadId` 推断）；`attachDaemonSession` 同样硬编码 | `src/sdk/debugger.ts:456-458,1708` |

## 2. 修复任务清单

### U1（修 C8）：游标操作原子化

- `DaemonServer` 新增 `withCursorLock(conn, fn)`：per-connection promise 链（与 `withAwaitLock` 同构），串行化同一连接上对消费游标的"读→取→写"操作。
- `waitForEvent` 与 `output` 两个命令的处理体包进锁内。`conn` 为空（进程内直调 `dispatch`）时直接执行，调用方自行串行。
- 不为游标操作引入全局锁：不同连接的游标互相独立，无共享状态。

### U2（修 C9）：daemon 侧 logpoint continue 单一事实来源

- 新增协议命令 `logpointContinue`（`DaemonCommands`）。
- `DaemonServer` 维护 per-session `pausedStates: Map<string, boolean>` 作为目标暂停状态的单一事实来源：
  - 轮询泵将 stop 类事件写入缓冲时置 `true`（统一经 `pushEvent` helper）；
  - `invoke("resume")` 与 `logpointContinue` 真正执行 resume 后置 `false`；
  - `closeSession` 时删除，`stop()` 时清空。
- `logpointContinue { threadId? }` 处理：在 per-session `withLogpointLock`（独立于 `withAwaitLock`，避免被长期 await 阻塞）内检查 `pausedStates`，仅 `true` 时执行 `client.resume` 并置 `false`，返回 `{ continued: boolean }`。并发调用被锁串行化，TOCTOU 窗口消除。
- `DaemonClient` 新增 `logpointContinue(threadId?, sessionId?)`。
- SDK `handleLogpointHit` 的自动 continue：daemon 模式改走 `daemon.logpointContinue`（并按返回值刷新本地 `_state`）；本地模式保持 `_state !== "paused"` 检查 + `continue()`。单实例 `_logpointChain` 串行化保留（负责 evaluate 互斥），跨实例互斥由 daemon 状态保证。

### U3（修 C10）：裸 waitForStop 走严格语义

- `waitForStopViaDaemon` 的 mode 推断改为：显式 `since:"new"` **或水位为 null** 时用 `"new"`；仅有水位（恢复操作先行）时才用 `"since"` + 显式 `afterSeq`。
- 效果：无先行恢复操作的 `waitForStop()` 不再消费共享 `awaitCursors`，多消费者互吞问题在所有路径上消除；`continue→waitForStop` 主路径行为不变。
- 本地路径无需修改（`baseline` 未设时 `waitForStopWithSeq` 已是调用点严格语义）。

### U4（修 C11）：continueTo 绕过 logpoint 过滤

- `WaitForStopOptions` 新增内部选项 `ignoreLogpoints?: boolean`。
- `continueTo` 调用 `waitForStop` 时传入 `ignoreLogpoints: true`：临时断点命中即使与某 logpoint 同位置也直接返回。
- 用户调用 `waitForStop` 的 logpoint 过滤行为不变（`DebugEvent` 不携带断点 id，位置匹配在用户等待场景是正确语义，维持现状）。

### U5（修 C12）：生命周期互斥

- `Debugger` 新增 `_lifecycleChain` 与 `runExclusive(fn)`（与 `_logpointChain` 同构）。
- 实际逻辑提取为私有方法：`doConnect` / `doDisconnect` / `doSwitchSession` / `doAttachDaemonSession`；公共入口 `connect` / `disconnect` / `switchSession` / `restart` / `attachDaemonSession` 包进 `runExclusive`。`restart` 内部直接调用 `doDisconnect` / `doConnect`，避免嵌套锁死锁；`terminate` 经 `disconnect` 进入队列，不重复包裹。
- `DaemonServer.stop()` 入口置 `stopping` 标志；`debug` / `attach` 命令在 stopping 时抛 `CommandError("shutting_down")`，停止窗口内不再创建/附着会话。

### U6（修 C13）：switchSession/attach 状态推断

- `switchSession` 本地分支：按目标会话的 `activeThreadId` 推断 `paused` / `running`（与 daemon 分支同一启发式，替换硬编码）。
- `attachDaemonSession`：按 `meta.activeThreadId` 推断，替换硬编码 `paused`。
- 局限（已知启发式）：`activeThreadId` 仅在 stop 事件后设置且 resume 不清除，resume 后切回仍显示 paused；daemon 与本地分支保持一致，文档记录该限制。

## 3. 行为变更说明（需知悉）

- 裸 `waitForStop()`（无先行恢复操作）在 daemon 模式从"消费共享游标"变为"严格等待调用之后的 stop"。需要旧行为的消费者应先执行恢复操作或显式传 `since`。
- daemon 模式 logpoint 的自动 continue 由服务端折叠：同会话多个消费者对同一 stop 的重复 continue 只有一个真正下发 resume。
- daemon 停止窗口内的 `debug`/`attach` 请求返回 `shutting_down` 错误而不是创建出会被误清的会话。

## 4. 回归测试

- `src/sdk/__tests__/concurrency.test.ts` 追加：
  1. 裸 `waitForStop`（无水位）传 `mode="new"` 且不带 `afterSeq`（U3）。
  2. `continueTo` 与同位置 logpoint：临时断点命中不被过滤（U4）。
  3. daemon 模式 logpoint 命中走 `logpointContinue` 且不直调协议 `resume`（U2）。
  4. 本地 `switchSession` 按 `activeThreadId` 推断状态（U6）。
  5. 并发 `connect` 串行化：第二个调用在第一个完成后抛 `Already connected`（U5）。
- `src/daemon/__tests__/server.test.ts` 追加：
  1. 同连接并发 `waitForEvent` 不返回同一事件（U1）。
  2. `logpointContinue` 首次 `continued=true`、重复调用 `continued=false`（U2）。
- 覆盖复审后补充（第二轮）：
  1. 同连接并发 `output` 不重复/丢失行（U1 的 output 部分）。
  2. 无 stop 事件时 `logpointContinue` 返回 `continued=false`（U2 初始状态）。
  3. 未知会话的 `logpointContinue` 返回 `session_not_found`（U2 错误路径）。
  4. `attachDaemonSession` 按 `activeThreadId` 推断状态（有/无线程 → paused/running）（U6，此前无任何测试）。
  5. 并发 `disconnect` 串行且幂等（U5 补充）。
  6. daemon `switchSession` 状态断言：`activeThreadId` 为空 → `running`（U6，补强既有 daemon-integration 用例）。
- 验证命令：`npm run typecheck`、`npm run lint`、`npx vitest run src/sdk src/daemon`、`npm test`。

## 5. 不做项

- 不给 `DebugEvent` 增加断点 id 字段（跨协议回填成本高，U4 方案已消除主要冲突场景）。
- 不处理 `waitForStopWithSeq` 的 `since:"all"` 快路径不检查 abort（语义：`"all"` 是"立即取最近缓冲 stop"，abort 语义模糊，维持现状）。
- 不处理 autostart 双 spawn 的 probe→unlink TOCTOU（失败方以 fatal 退出收场，功能正确，仅错误信息可能误导）。
- 不升级 daemon 协议版本号（`logpointContinue` 为新增命令，向后兼容）。
