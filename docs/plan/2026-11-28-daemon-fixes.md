# Daemon 集成缺陷修复实施计划

> 基于对提交 `ba63415 add daemon session` 的设计审查与运行时验证（真实构建产物 + mock daemon 复现）得出的修复方案。按 Task 顺序执行，每个 Task 以可测试的交付物收尾。

**Goal:** 修复 daemon 持久会话的两个阻断性集成缺陷（会话无法重附着、await 水位随进程丢失），补齐事件消费/IPC/轮询的健壮性缺口，完成原计划 Task 5 未兑现的 CLI 命令，接入 SDK facade，并修复文档与既有 typecheck 错误。

## 问题清单

| # | 严重度 | 问题 | 根因 | 修复任务 |
|---|--------|------|------|----------|
| P1 | 🔴 阻断 | CLI 无法附着 daemon 已有会话：`dap --daemon --session <id> threads` 报 "No active debug session"，threads/step/continue/break/eval/inspect/stop/restart 在 daemon 模式下跨进程全部不可用 | CLI 每命令新进程，`--session` 走本地空 Map 的 `setCurrentSession`（恒 false）；`currentSessionId`/`activeThread`/`activeFrameIndex` 状态归属 CLI 进程而非 daemon | Task 1 |
| P2 | 🔴 阻断 | `await` 在新 CLI 进程中 1ms 内返回陈旧 stop 事件（实测 seq=1 旧事件立即返回） | 水位 `_lastSeq` 存在每进程新建的 `DaemonClient` 上，`awaitStop(afterSeq=0)` → `waitForStop(0)` 命中缓冲中任意旧事件 | Task 2 |
| P3 | 🟡 中等 | `DaemonClient._lastSeq` 不按会话区分；`notifySessionClosed` 无条件清零 → 多会话水位污染 | client 级单一水位 + 无差别重置 | Task 2 |
| P4 | 🟡 中等 | `DaemonProtocolClient.waitForEvent` 对已缓冲事件永远返回 null（`waitForAny` 不消费已有事件） | daemon `waitForEvent` 命令无消费游标 | Task 3 |
| P5 | 🟡 中等 | pollLoop 串行轮询所有会话，N 会话事件延迟叠加至 N×200ms | 逐会话 `await waitForEvent` 串行 | Task 3 |
| P6 | 🟡 中等 | daemon 崩溃后客户端 pending 请求干等 30s 超时 | `IpcConnection` 缺断开通知 | Task 4 |
| P7 | 🟢 低 | 默认 socket 在 `/tmp`，多用户机器可被同机用户连接/劫持；`createIpcServer` 无条件 unlink 不校验占用（TOCTOU） | 无 XDG 运行时目录回退、无占用探测 | Task 4 |
| P8 | 🟢 低 | `session_${Date.now()}` 同毫秒冲突 | 无唯一性保障 | Task 6 |
| P9 | 🟢 低 | `continue --to` 设置临时断点后立即删除（未等待命中），run-to-location 失效 | resume 后同步 removeBreakpoint | Task 5 |
| P10 | 🟡 中等 | 原计划 Task 5 未兑现：`frame` 命令、`break enable/disable`、`--condition/--hit-count` 均未实现但被勾选 `[x]` | — | Task 5 |
| P11 | 🟡 中等 | SDK facade（`Debugger`）未接入 daemon，SDK 用户无法使用持久会话 | — | Task 6 |
| P12 | 🟢 低 | daemon 模式下 enable/disable 断点无 fallback 模拟（模拟状态在 CLI 本地进程，跨命令丢失） | 模拟逻辑落在 CLI 端 SessionManager | Task 5 |
| P13 | 🟢 低 | typecheck 失败（3 个既有错误）；preAction hook `thisCommand.name()` 实为 program 名，`--daemon daemon status` 会误连 | — | Task 6 |
| P14 | 🟢 低 | README 无 daemon 文档；`AGETNS.md` 文件名拼写错误 | — | Task 6 |

## 分任务方案

### Task 1: 会话重附着与活动上下文持久化（修 P1）

**设计：** 会话本体与活动上下文（activeThread/activeFrame）统一归属 daemon 侧；CLI 每条命令启动时"附着"（attach）到 daemon 当前会话或 `--session` 指定会话。

- `protocol.ts`：`DaemonCommands` 增加 `attach`、`state`。
- `server.ts`：
  - `attach` 命令：`{ sessionId? }`（缺省取 daemon 当前会话）→ 校验存在 → 将 daemon 端 `currentSessionId` 切至目标 → 返回与 `debug` 相同结构的 `RemoteSessionMeta`（含 host/port）。不存在报 `session_not_found`。
  - `state` 命令：`get`/`set` 会话的 `activeThreadId`/`activeFrameIndex`（持久在 daemon 进程内）。
- `manager.ts`：新增 `registerSession(client, config, id?)` —— 注册外部已连接 client（不触发 createClient），复用 daemonSessionId 推导逻辑；`createSession` 重构复用之。
- `cli/index.ts`：
  - preAction 修复 hook 签名（`thisCommand, actionCommand`），`daemon` 子命令与 `debug`/`sessions` 跳过 attach；其余命令 attach 失败时：显式 `--session` 报错退出，否则静默（由命令自身提示无会话）。
  - `loadSessionState()`/`saveSessionState()` helper：daemon 模式读写 daemon `state` 命令，本地模式读写本地 SessionManager；`resolveThreadId`、`buildAutoContext`、`thread`、`await` 命令全部接线。

### Task 2: await 服务端水位 + 按会话水位（修 P2/P3）

- `server.ts`：新增 `awaitCursors`（per-session）。`await` 命令未显式传 `afterSeq` 时使用服务端游标（初始 0），命中后推进游标 → 每个 CLI 进程的 `await` 消费"上次消费之后"的下一个 stop 事件；显式 `afterSeq` 保留原语义（SDK 无状态多消费者）。
- `client.ts`：水位改为 `lastSeqBySession` Map（pending 记录 sessionId，响应 seq 按 session 归账）；`notifySessionClosed(sessionId)` 只清除该会话；`awaitStop(timeoutMs, sessionId?, afterSeq?)` —— `afterSeq` 未传且无 sessionId 时走服务端游标（params 不带 afterSeq），显式传则兼容旧语义。
- `cli/index.ts`：`await` 命令改为 `daemonClient.awaitStop(timeoutMs)`（无 afterSeq）。

### Task 3: 事件消费游标 + 轮询并行化（修 P4/P5）

- `server.ts`：
  - 新增 `eventCursors`（per-session）；`waitForEvent` 命令先按游标消费已缓冲事件（逐个不重复），缓冲空且 `timeoutMs>0` 时等待新事件并推进游标 → `DaemonProtocolClient.waitForEvent` 语义与本地协议一致。
  - `pollLoop` 改为 per-session 并行 `Promise.all`，单轮耗时上限 `pollIntervalMs`；stop/debug/stop session 时同步清理三组游标。
- `eventBuffer.ts`：`notifyWaiters` 中 `waitForAny` 由广播改单播（只唤醒最早 waiter），避免并发消费者重复消费同一事件。

### Task 4: IPC 健壮性与 socket 安全（修 P6/P7）

- `transport.ts`：
  - `IpcConnection` 增加 `onClose(cb)`；socket `close` 事件触发回调。
  - 新增 `probeSocketActive(path)`：连接成功即占用；`createIpcServer` 在 POSIX 上对已存在路径先探测——占用则报错拒绝（避免 unlink 活跃 socket），否则视为 stale 清理后监听。
  - 默认 socket 目录改为 `defaultSocketDir()` = `$XDG_RUNTIME_DIR`（回退 `os.tmpdir()`），裸名展开同目录。
- `client.ts`：注册 `onClose` → 立即 reject 全部 pending（`connection_closed`），不再等 30s 超时。

### Task 5: CLI 命令补齐 + enable/disable 模拟归 daemon（修 P10/P9/P12）

- `server.ts`：`invoke` 对 `enableBreakpoint`/`disableBreakpoint` 特判路由到 daemon 端 `manager.enable/disableBreakpoint`（extended 优先、fallback 模拟），模拟缓存状态持久在 daemon 进程。
- `cli/index.ts`：
  - 新增 `frame <index|up|down>` 命令：设置活动帧（持久到 daemon），输出该帧上下文（gdb 惯例 up=索引+1）。
  - 新增 `break enable|disable <id>`：经 `SessionManager.enable/disableBreakpoint`（daemon 模式下转发至 daemon 端模拟）。
  - `break add` 增加 `--condition`（优先于内联解析）与 `--hit-count`（协议无对应参数时明确提示不支持，不静默忽略）。
  - `continue --to` 修复：resume 后等待 stop 事件（daemon 模式走服务端水位 await，本地模式轮询 waitForEvent），命中后再清理临时断点（finally 保证清理）。

### Task 6: SDK 接入 + 杂项（修 P11/P8/P13/P14）

- `sdk/debugger.ts`：`Debugger` 新增 `useDaemon(socketPath?)`（连接 daemon、注入 `remoteClientFactory`），`disconnect` 时关闭 daemon 连接；保持既有 API 兼容。
- `manager.ts`：会话 ID 追加进程内单调序号，消除同毫秒冲突。
- `src/protocol/dap/client.ts`：修复 2 处 TS4111（index signature 访问改括号形式）。
- `src/protocol/lldb/__tests__/client.test.ts`：删除未使用变量（TS6133）。
- `README.md`：补 daemon 章节（CLI 用法、SDK 示例、安全说明）；`AGETNS.md` → `AGENTS.md`。

### Task 7: 全量验证

- `npm run typecheck` 0 错误；`npm run test:unit` 全过；`npm run build` 成功。
- 回归验证脚本（真实构建产物 + mock daemon）：attach 重附着、await 服务端水位（新进程不返回陈旧事件）、frame/state 持久化。
- `git add -A && git diff --cached > <patch>` 生成补丁。

## 接口契约（新增部分）

```ts
// protocol.ts
export const DaemonCommands = { /* 原有 */, attach: "attach", state: "state" } as const;

// server.ts attach 响应（与 debug 一致，另附 target 信息）
interface RemoteSessionMeta { sessionId; protocol; languages; connected; host?; port? }

// server.ts state 命令
// get: {} → { sessionId, activeThreadId?, activeFrameIndex }
// set: { activeThreadId?, activeFrameIndex? } → 同上（先应用 patch）

// client.ts
awaitStop(timeoutMs?: number, sessionId?: string, afterSeq?: number): Promise<unknown>
// afterSeq 未传且 sessionId 未传 → 服务端游标模式；显式 afterSeq → 无状态模式

// transport.ts
interface IpcConnection { /* 原有 */ onClose(cb: () => void): void }
export function defaultSocketDir(): string;   // XDG_RUNTIME_DIR || os.tmpdir()

// manager.ts
registerSession(client: DebugProtocol, config: DebugConfig, id?: string): string
```

## 决策记录

| 决策 | 理由 |
|------|------|
| attach/state 作为 daemon 命令而非 CLI 本地状态 | 会话归属 daemon 进程，CLI 每命令新进程，只有 daemon 侧能持久 |
| await 服务端游标为默认、显式 afterSeq 为兼容 | CLI 单消费者场景需要跨进程水位；SDK 多消费者需要无状态语义，两者并存 |
| waitForEvent 采用消费游标 | 与 output 命令的 cursor 语义对齐，事件不丢不重 |
| enable/disable 模拟路由到 daemon 端 manager | 模拟缓存（remove+记录/re-set）必须跨 CLI 进程存活 |
| 默认 socket 目录迁至 XDG_RUNTIME_DIR | 缓解 /tmp 多用户连接/劫持风险；无 XDG 时回退 tmpdir 保持兼容 |
| 占用探测拒绝而非静默 unlink | 避免 unlink 活跃 daemon 的 socket 造成双 daemon 状态 |
| SDK 走 useDaemon 实例方法而非静态构造重载 | 保持 connect() 现有签名兼容，链式调用清晰 |
