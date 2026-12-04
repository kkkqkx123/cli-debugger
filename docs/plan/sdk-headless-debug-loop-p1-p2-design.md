# SDK 无头调试闭环 P1/P2 细化设计与实现方案

> 前置：`sdk-headless-debug-loop-design.md`（P0 已完成，提交 `update sdk p0`）。
> 本文档细化 P0 之后剩余的 **P1** 与 **P2** 任务，并给出可直接落地的接口、行为约定、错误处理与测试方案。
> 代码一律使用英文；文档使用中文。

---

## 1. 目标与范围

P0 已经打通「启动 / 等待停止 / 输出 / 递归变量 / 断点命中次数」的本地闭环。P1/P2 在此基础上补齐：
让 SDK 在 **daemon 托管、多会话、强类型事件、完整检查能力、批量与持久化** 等场景下同样可用，并把若干调试体验（日志点、数据断点、多目标编排）收敛为显式 API。

### 1.1 P1 交付物（本次实现）

| 能力 | API | 落地方式 |
|---|---|---|
| daemon 统一等待 | `waitForStop()` 在 daemon 模式走 `daemon.awaitStop`（服务器端游标） | 不再本地拼装事件监听与超时 |
| 会话管理 | `sessions()` / `switchSession()` / `restart()` / `stop()` | 复用 daemon `sessions` / `attach` / `stop` 与 `SessionManager` |
| 事件强类型 | `StopEvent` / `TerminatedEvent`，`SdkEventMap` 补齐 `exception/pause/step/stopped/terminated` | 类型层增强，运行期仍派发 `DebugEvent` |
| 协议元数据（普通模式） | `version()` / `protocolCapabilities()`（别名 `getCapabilities()`） | 转发 `client.version()` / `client.capabilities()` |
| 检查能力 | `threadState()` / `setField()` / 可配置源码上下文行数 | 转发协议；`sourceContextLines` 影响自动上下文 |
| 执行便捷 API | `continueTo(location)` / `breakOnException()` | 临时断点 + `waitForStop`；异常断点封装 |
| enable/disable 回退 | `enableBreakpoint()` / `disableBreakpoint()` 在扩展协议缺失时回退 `SessionManager` 模拟 | 统一行为 |
| daemon 托管启动 | `Debugger.launch({ daemon: true })` | 目标由 daemon 进程托管，SDK 仅持有远程会话 |

> 说明：`Debugger` 已存在只读 getter `capabilities`（返回 daemon 会话能力 `SessionCapabilities`）。为避免命名冲突，协议能力以 `protocolCapabilities()` 暴露，`getCapabilities()` 作为其别名。

### 1.2 P2 交付物（本次实现 + 明确不做项）

| 能力 | API | 说明 |
|---|---|---|
| 日志点 | `addLogpoint()` / `removeLogpoint()` / `formatLogpointMessage()` | 命中时渲染消息注入输出并自动继续，不真正停下 |
| 命中计数可视化 | `breakpointHitCounts()` | 汇总每个断点 `hitCount` / `hitCondition` |
| 数据断点 | `dataBreakpoint(field, access)` | 映射 `field-access` / `field-modify` |
| 断点续传 | `exportBreakpoints()` / `importBreakpoints()` | 断点导出与恢复 |
| 事件持久化读取 | `replayEvents(since)` | daemon 模式下读取历史事件 |
| 多目标编排 | `DebuggerGroup`（`add` / `each` / `parallel` / `stopAll`） | 串行/并行编排多个 Debugger |
| 反向调试 / 时间旅行 | `supportsReverseDebugging()` / `reverseContinue()` / `stepBack()` | **占位**：能力探测为 false 时抛明确错误；底层协议未支持前不实现 |

> 反向调试、时间旅行依赖协议层的 `reverseContinue`/`stepBack`，当前 JDWP/DLV/LLDB/CDP 均无统一支持，故仅提供显式能力探测与清晰报错，避免“看起来成功实则无效”。

---

## 2. P1 细化设计

### 2.1 daemon 模式统一 `waitForStop`

**契约**：`waitForStop(options)` 语义与 P0 一致（`since`/`timeout`/`signal` 返回 `DebugEvent | null`）。差异仅在实现来源：

- 本地模式（`_daemon === null`）：沿用 `DebuggerEventEmitter.waitForStop`（本地事件流 + 停止序号）。
- daemon 模式（`_daemon !== null`）：调用 `DaemonClient.awaitStop(timeout, sessionId, afterSeq?, mode)`。服务端 `await` 命令维护跨连接持久游标，能在客户端重连后继续等待。

映射规则：

| SDK 选项 | daemon `mode` |
|---|---|
| `since: "new"`（默认） | `"new"` |
| `since: "all"` | `"all"` |
| `since: "since"`（内部） | `"since"` |

- `timeout <= 0` 视为“不超时”，daemon 侧传一个足够大的上限（24h），避免服务端把 0 解释成 30s。
- 返回的 `BufferedEvent` 取 `.event`；随后调用 `handleProtocolEvent(event)` 做幂等状态同步（活动线程、paused 状态），保证即使本地轮询尚未派发也不会读到旧线程。
- 支持 `AbortSignal`：与 daemon 请求做 `race`，中止返回 `null`（后台请求自然完成或超时，不阻塞）。

**为什么不是让 SDK 完全关闭本地轮询**：本地轮询（`DaemonProtocolClient.waitForEvent`）仍负责 `on()` 订阅派发与 output 采集；停止等待改走 `awaitStop` 是为了获得“跨进程持久游标 + 原子等待”语义，二者读取的是同一个 daemon `EventBuffer`（`since(seq)` 只读不消费），不会互相吞事件。

### 2.2 会话管理

```ts
export interface SdkSessionInfo {
  id: string;
  protocol: string;
  target: string;
  status?: string;
  activeThreadId?: string;
  createdAt?: Date;
}
```

- `sessions()`：daemon 模式走 `sessions` 命令（返回 `SessionInfo[]` 反序列化结果）；本地模式走 `manager.listSessions()`。
- `switchSession(id)`：
  - daemon：`attach` 命令拉取 `RemoteSessionMeta`，注册/替换为新的 `DaemonProtocolClient`，重启轮询，更新 `_config` 与 `_capabilities`。
  - 本地：`manager.setCurrentSession(id)`，并把轮询切换到该会话的 client。
  - 找不到会话抛 `Error("Session '...' not found")`。
- `stop(sessionId?)`：优先关闭指定会话；daemon 模式发送 `stop` 命令；本地调用 `manager.closeSession`。关闭当前会话后若已无连接则状态置 `disconnected`。
- `restart()`：记录原始 `launch`/`attach` 参数与 daemon socket；`disconnect({ terminateTarget: true })` 后按原模式重建（daemon 重新 `useDaemon`，launch 重新拉起目标）。返回 `this` 便于链式调用。

### 2.3 事件契约强类型

在 `events.ts` 增补类型（运行期不变，仅类型收益）：

```ts
export type StopEventType =
  | "breakpoint" | "exception" | "step" | "pause"
  | "stopped" | "thread-stopped" | "thread-suspended";

export interface StopEvent {
  type: StopEventType;
  threadId: string;
  location: string;
  timestamp: Date;
  reason?: string;
  data?: unknown;
}

export interface TerminatedEvent {
  type: "terminated" | "vm_death" | "exited";
  threadId?: string;
  exitCode?: number;
  timestamp: Date;
  data?: unknown;
}
```

`SdkEventMap` 增加 `exception`/`step`/`pause`/`stopped: (e: StopEvent) => void`、`terminated: (e: TerminatedEvent) => void`。`on/off/once` 重载沿用泛型约束即可获得补全。

### 2.4 协议元数据与检查

- `version(): Promise<VersionInfo>` → `client.version()`。
- `protocolCapabilities(): Promise<Capabilities>`，别名 `getCapabilities()` → `client.capabilities()`。
- `threadState(threadId?)`：解析活动线程后转发 `client.threadState`。
- `setField(objectId, fieldId, value)`：转发 `client.setField`。
- 可配置源码上下文行数：`sourceContextLines`（默认 5），构造时可由 `config.sourceContextLines` 初始化；`setSourceContextLines(n)` 链式设置；`buildAutoContext` 使用该值；`query.sourceContext({ contextLines })` 支持按次覆盖。

### 2.5 执行便捷 API

- `continueTo(location, { condition?, timeout?, threadId? })`：
  1. 在 `location` 设临时断点；2. `continue()`；3. `waitForStop({ timeout })`；4. `finally` 删除临时断点。返回命中事件或 `null`。
- `breakOnException(location = "*", { condition?, hitCount? })`：以 `type: "exception"` 调用 `setBreakpoint` 的便捷封装（协议支持差异由底层报错体现）。

### 2.6 enable/disable 回退

`enableBreakpoint`/`disableBreakpoint`：
1. 扩展协议实现存在 → 直接调用；
2. 否则若 `SessionManager` 提供 `enableBreakpoint`/`disableBreakpoint`（remove+cache / 重设的模拟实现）→ 调用；
3. 都不支持 → 抛 `UnsupportedOperation` 风格错误。

### 2.7 daemon 托管启动

`LaunchOptions` / `AttachOptions` 新增：

```ts
daemon?: boolean | { socketPath?: string; autoStart?: boolean };
```

`Debugger.launch({ ..., daemon: true })`：
1. `normalizeLaunchConfig` 得到带 `launch: true` 的配置；
2. `useDaemon(socketPath, { autoStart })` 注入 `remoteClientFactory`；
3. `connect()` 经由工厂执行 daemon `debug` 命令 —— **目标与适配器在 daemon 进程启动**；
4. SDK 返回的 `Debugger` 只是一个指向远程会话的门面。`terminate()`/`disconnect()` 关闭会话时，daemon 侧一并回收目标进程。

`useDaemon` 额外记录 `_daemonSocketPath` 以支持 `restart()`。

---

## 3. P2 细化设计

### 3.1 日志点（Logpoint）

```ts
export interface LogpointOptions {
  location: string;
  message: string;          // 支持 {expr} 占位符
  condition?: string;
  hitCount?: number;
}

export interface LogpointHandle {
  breakpointId: string;
  location: string;
  message: string;
  cancel(): Promise<void>;
}

export function formatLogpointMessage(
  template: string,
  values: Record<string, unknown>,
): string;
```

- `addLogpoint`：以 `condition`/`hitCount` 设置断点，并注册 `breakpoint` 事件监听。
- 命中处理：location 匹配时，提取 `{expr}` 令牌 → 逐项 `evaluate` → `formatLogpointMessage` 渲染 → 以 `[logpoint <loc>] <text>` 注入输出缓冲 → 自动 `continue`。
- `formatLogpointMessage` 规则：`{name}` 用 `values[name]` 替换；未知令牌保留原样；`{{`/`}}` 转义为字面花括号。纯函数，便于单测。
- `cancel()`：注销监听 + 删除断点。`disconnect` 时统一释放监听，避免泄漏。

### 3.2 命中计数可视化

`breakpointHitCounts()` 基于 `client.breakpoints()` 汇总 `{ id, location, hitCount, hitCondition, enabled }`，供 CI/Agent 判断“循环第 N 次”是否达成。

### 3.3 数据断点

`dataBreakpoint(field, access = "write", { condition?, hitCount? })`：
- `access: "read"` → `type: "field-access"`
- `access: "write" | "readwrite"` → `type: "field-modify"`
返回断点 ID；不支持 `field-access`/`field-modify` 的协议由底层报错。

### 3.4 断点续传

```ts
export interface SavedBreakpoint {
  location: string;
  condition?: string;
  hitCount?: number;
  enabled?: boolean;
}
```

- `exportBreakpoints()`：导出当前断点的可序列化快照。
- `importBreakpoints(list)`：逐条重建（`enabled: false` 跳过）。

### 3.5 事件持久化读取

`replayEvents(since = 0)`：daemon 模式下调用 `events` 命令读取 `EventBuffer` 历史（`BufferedEvent[]` → `DebugEvent[]`）；本地模式返回 `[]`（本地不保留跨连接历史）。配合 daemon 的持久缓冲实现“断点续传级别”的事件回看。

### 3.6 多目标编排（`DebuggerGroup`）

```ts
export class DebuggerGroup {
  add(name: string, debugger: Debugger): this;
  get(name: string): Debugger | undefined;
  names(): string[];
  get size(): number;
  each(fn: (dbg: Debugger, name: string) => Promise<void> | void): Promise<void>;      // 串行
  parallel(fn: (dbg: Debugger, name: string) => Promise<void> | void): Promise<void>;  // 并发
  stopAll(): Promise<void>;      // 依次 terminate
  disconnectAll(options?): Promise<void>;
}
```

纯编排逻辑，不持有协议细节；并发用 `Promise.all`，串行用 `for...of`（避免顺序不确定）。

### 3.7 反向调试 / 时间旅行（占位）

- `supportsReverseDebugging()`：若 client 声明 `supportsFeature("reverse")` 则 true，否则 false。
- `reverseContinue()` / `stepBack()`：当前一律抛 `Reverse debugging is not supported by this session`，直到协议层提供能力为止。

---

## 4. 兼容性与风险

- 所有新增 API 均为**增量**，不改变 P0 已有签名；`waitForStop`/`output`/`launch` 行为对本地调用保持不变。
- daemon 模式下 `waitForStop` 依赖 `DaemonClient.awaitStop`；该命令已存在于现有 daemon 协议，无需升级协议版本。
- `capabilities` 命名冲突：保留 getter，协议能力改名 `protocolCapabilities()`。
- 日志点依赖 `evaluate`，协议不支持时占位符保留原文并在输出中提示，不影响主流程。
- 反向调试仅占位，避免误导。

---

## 5. 测试计划

单元测试位于 `src/sdk/__tests__/`，沿用 P0 的 mock 风格（mock `SessionManager`、注入伪 `DaemonClient`）：

| 用例 | 断言 |
|---|---|
| daemon waitForStop | 走 `daemon.awaitStop`，`since=all` 返回已缓冲停止事件，超时返回 null |
| sessions() | daemon 读 `sessions`；本地读 `manager.listSessions` |
| switchSession() | daemon 发送 `attach` 并切换轮询；本地 `setCurrentSession` |
| stop() | 发送 daemon `stop` 或关闭本地会话 |
| version/capabilities | 转发 `client.version()` / `client.capabilities()` |
| threadState/setField | 正确转发参数 |
| sourceContextLines | 自动上下文行数随设置变化；query 支持按次覆盖 |
| continueTo | 设置临时断点→继续→等待→删除 |
| breakOnException | `setBreakpoint` 第三参为 `exception` |
| enable/disable 回退 | 扩展缺失时调用 manager 模拟方法 |
| daemon launch | `useDaemon` + `connect`，目标由 daemon 托管；terminate 关闭会话 |
| 日志点渲染 | `formatLogpointMessage` 占位符替换/转义；命中自动注入输出并继续 |
| 命中计数 | `breakpointHitCounts` 映射正确 |
| 数据断点 | `read`→`field-access`，`write`→`field-modify` |
| 断点导出/导入 | 快照往返一致 |
| replayEvents | daemon 返回历史事件；本地返回 [] |
| DebuggerGroup | 串行顺序、并发完成、stopAll 全部终止 |

验证命令：`npm run typecheck`、`npm run lint`、`npx vitest run src/sdk`、`npm test`。
