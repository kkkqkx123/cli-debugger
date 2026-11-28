# Daemon 集成分析与修改方案

> 分析基线：`main@59d756f`（2026-11-28，`update daemon integration 2`），远端无更新提交。
> 分析范围：`src/daemon`、`src/ipc`、`src/session`、`src/cli`、`src/sdk`、`src/protocol`、`src/platform`、`src/monitor`。
> 验证环境：Node.js v22.11.0、npm 10.9.0、Linux。
>
> **实现状态（2026-11-28 补丁）**：P0、P1 以及 P2 的 IPC 版本握手、传输安全、序列化、退出码、空闲退出已落地；launch、Backend/TargetController 抽象、hit-count、日志轮转、自动启动与认证未在本补丁启用，见第 12 节。

## 1. 结论摘要

1. **设计方向合理，但当前集成不完整，真实运行不可用。**
   CLI、SDK、`standalone` 三个入口都没有加载协议注册模块，运行态协议注册表为空。`dap debug`、`Debugger.connect`、`dap --daemon debug` 全部报 `Protocol 'jdwp' is not registered`。组件级 885 个单元测试全部通过，但没有一条进程级测试覆盖真实入口。
2. **daemon 子命令存在阻断性钩子缺陷。**
   `preAction` 用叶子命令名判断 `daemon`，且 `optsWithGlobals()` 会合并子命令的 `--socket`，导致 `dap --socket X daemon start/status/stop` 被误判为调试命令并 `exit 2`。
3. **多会话、事件语义、SDK 生命周期仍有多处 P1 缺陷。**
   `context` 读本地空状态；`state/await/output/continue --to` 不带 `sessionId`，依赖 daemon 全局 current；`await` 首次会返回历史 stop；`await/waitForEvent/output` 三套游标互不统一；请求超时与 await 超时同为 30s；SDK 断线后事件轮询会热循环。
4. **协议后端并非同构，统一 200ms 轮询模型不合理。**
   JDWP 是 JVM 内 agent + 单调试连接；Delve 是独立 headless server，本身可多客户端；LLDB 由本项目 Python bridge 持有目标进程；DAP adapter 是外部常驻进程。四类后端的“谁拥有进程、事件如何产生、断线如何恢复、能否输出程序 stdout”完全不同。
5. **建议采用“统一 daemon 进程 + 分后端策略”的设计，而不是“统一事件轮询策略”。**
   抽象 `SessionBackend`（attach/launch）、`EventSource`（push/state-poll/callback）、`TargetController`（spawn/terminate/reap）和 `SessionCapabilities`（events/output/reattach/launch），按能力暴露命令；JDWP 必须改为单一 reader + 事件队列，DLV 不应高频 `getState`，LLDB 应使用 bridge 回调，DAP 应复用其事件队列。

## 2. 验证基线

| 检查项 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run build` | 通过 |
| `npm run test:unit` | 56 个测试文件、885 个用例全部通过 |
| `import` CLI 入口后的 `getRegisteredProtocols()` | `[]` |
| `import` SDK 入口后的 `Debugger.connect({protocol:"jdwp"})` | `Protocol 'jdwp' is not registered` |
| `dap daemon start`（默认 socket） | 成功 |
| `dap --daemon debug jdwp -p 1` | `Failed to start debug session: Protocol 'jdwp' is not registered` |
| `dap --daemon sessions` | `No active sessions`（正常返回） |
| `dap --socket <path> daemon start` | preAction 先连接 daemon，失败后 `exit 2` |
| `dap --socket <不存在> daemon status` | `exit 2` 与 `Cannot connect`，而不是提示 daemon 未运行 |
| 事件游标实测 | `waitForEvent` 消费 seq=1 后，`await` 再次返回同一 seq=1 事件 |

复现命令见附录。

## 3. 现有集成架构

### 3.1 组件与职责

| 组件 | 文件 | 职责 |
| --- | --- | --- |
| IPC 传输 | `src/ipc/transport.ts` | 4 字节长度前缀 + JSON，Unix socket / Windows named pipe；连接关闭通知；socket 占用探测 |
| IPC 协议 | `src/daemon/protocol.ts` | 请求/响应信封、命令名、invoke 白名单、Date 序列化 |
| daemon 服务端 | `src/daemon/server.ts` | 持有 `SessionManager`、每会话 `EventBuffer`、三套游标；命令分派；事件轮询 |
| daemon 客户端 | `src/daemon/client.ts` | 请求/响应匹配、按会话水位、断线拒绝 pending |
| 远程协议适配 | `src/daemon/remoteProtocol.ts` | 把 `DebugProtocol` 方法转发为 `invoke`；`close` 转为 daemon `stop` |
| 事件缓冲 | `src/daemon/eventBuffer.ts` | 单调 seq、容量淘汰、`waitForStop`/`waitForAny` |
| 常驻入口 | `src/daemon/standalone.ts` | 被 `daemon start` detached 拉起；收到 shutdown/SIGTERM 停止 |
| 会话管理 | `src/session/manager.ts` | 本地会话、client factory 注入、attach 注册、enable/disable 模拟 |
| CLI | `src/cli/index.ts` | preAction 连接/attach；命令路由；自动上下文；daemon 子命令 |
| SDK | `src/sdk/debugger.ts`、`src/sdk/events.ts` | `useDaemon`、`connectViaDaemon`、事件轮询 |

### 3.2 CLI daemon 模式调用链

```text
dap --daemon <command>
  preAction
    ├─ DaemonClient.connect()
    ├─ SessionManager.setClientFactory(remoteClientFactory)
    └─ DaemonCommands.attach
         └─ SessionManager.registerSession(DaemonProtocolClient)

<command>
  ├─ DaemonProtocolClient.<method>
  │    └─ DaemonCommands.invoke (whitelist)
  │         └─ DaemonServer 内真实 DebugProtocol client
  ├─ loadSessionState / saveSessionState
  │    └─ DaemonCommands.state
  └─ await/output
       └─ DaemonCommands.await / output
```

### 3.3 SDK daemon 模式调用链

```text
Debugger.useDaemon(socketPath)
  ├─ DaemonClient.connect()
  └─ manager.setClientFactory(remoteClientFactory)

Debugger.connect()
  ├─ manager.createSession(config)
  │    └─ remoteClientFactory -> DaemonCommands.debug
  └─ events.startPolling(DaemonProtocolClient)
       └─ DaemonCommands.waitForEvent (eventCursor)
```

### 3.4 事件与状态模型

- daemon 的 `pollLoop` 是底层协议 `waitForEvent` 的唯一消费者（每个会话每 200ms 最多取 1 个事件）。
- 事件进入每会话的 `EventBuffer`，分配单调 seq。
- 消费者有三套游标：
  - `awaitCursors`：CLI `await`/`continue --to`，命中 stop 后推进；
  - `eventCursors`：SDK/远程 `waitForEvent`，逐事件推进；
  - `outputCursors`：`output` 命令，按事件 seq 推进。
- `attach/state` 把会话与活动线程/帧放在 daemon 侧，跨 CLI 进程持久。
- `debug` 在 daemon 内创建真实协议 client，CLI 退出后会话保留。

## 4. 各协议是否已有持续运行进程

结论：**四类后端都已有某种持续运行进程，但项目当前只拥有 LLDB 的进程生命周期；JDWP/DLV/DAP 在本项目内只是连接客户端。**

| 后端 | 持续运行进程 | 谁启动/拥有 | 调试连接语义 | 断开后的行为 | 当前项目是否管理进程 |
| --- | --- | --- | --- | --- | --- |
| JDWP | 目标 JVM + 其内部 jdwp agent | 用户/外部构建系统/IDE 启动；本项目不 spawn | `dt_socket` 单调试会话；JVM 在断点处挂起 | JVM 继续运行；能否重新 accept 新连接取决于 agent 实现，OpenJDK 常见为单连接，通常需要重启 JVM 才能再次调试 | 否，仅 `net.Socket` |
| Delve（DLV） | `dlv --headless` server + 被调试 Go 进程 | 用户启动；若未来 launch 则由 daemon 启动 | JSON-RPC；命令可多路复用 | `close()` 调用 `RPCServer.Detach {kill:false}`，目标继续；server 是否继续接受连接取决于 `--accept-multiclient` 与版本 | 否，仅 RPC |
| LLDB | 本项目 spawn 的 Python bridge + LLDB target | 本项目启动并拥有 | bridge 的 id 多路复用；`launch` 启动 target | `close()` 停止 bridge，target 生命周期随之结束 | 是，但仅在当前 CLI/daemon 进程内 |
| DAP（debugpy/js-debug） | DAP adapter 进程 + 目标进程 | 通常由用户/IDE 启动；本项目可连接但不 spawn | DAP request/response + event | `disconnect {terminateDebuggee:false}` 结束会话；adapter 是否退出取决于 adapter 与启动参数 | 否，仅 TCP |

补充证据：

- JDWP：`src/protocol/jdwp/client.ts:57` 建立 TCP；`:134-160` 仅 `socket.end()`，不发送 VM.Disconnect，也不管理 JVM。
- DLV：`src/protocol/dlv/client.ts:75-101` 连接 RPC，关闭时 `Detach(kill=false)`；项目内没有 `dlv` 启动代码。
- LLDB：`src/protocol/lldb/client.ts:117-155` 启动 bridge、连接 target、必要时 `launch`；`:157-165` 停止 bridge。
- DAP：`src/protocol/dap/client.ts:69-172` 建立 TCP、注册事件、初始化/配置、`disconnect`。
- `src/cli/index.ts:325-341` 只把 `--pid`/`--program` 写入配置；除 LLDB 外没有启动目标进程。
- `src/platform/process.ts` 只有进程发现（按名称/PID 查找），没有 spawn/kill/reap；`src/monitor` 未被 CLI 使用。
- `src/types/config.ts` 为 `passthrough`，能接受 `launchArgs`、`attachPid`、`target` 等字段，但 JDWP/DLV/DAP 没有消费这些字段。

### 4.1 这对 daemon 设计的含义

1. **JDWP 的 daemon 价值主要是“保持连接 + 缓存状态”**，而不是“启动 JVM”。如果 daemon 断开，目标 JVM 通常无法直接重连；但 daemon 也不能替代用户启动 JVM 的过程。若要做 launch，需要 daemon 负责构造 `-agentlib:jdwp=...` 并解析动态端口。
2. **DLV 与 daemon 职责重叠。** Delve server 本身常驻且支持多客户端（需 `--accept-multiclient`）。如果用户已经这样启动 dlv，CLI 每次直连即可获得大部分能力；daemon 只剩活动线程/帧缓存、事件缓冲、统一多项目管理的价值。强行让 daemon 高频 `getState` 反而增加负载。
3. **LLDB 必须由 daemon 持有。** bridge 和 target 的生命周期绑定在进程内，CLI 每命令直连会反复启动/杀死 target。当前把 LLDB session 放在 daemon 是正确方向。
4. **DAP 的 adapter 生命周期不由本项目决定。** daemon 保持 DAP 连接是合理的，但“启动 adapter/目标”需要单独设计，不能假设 `--program` 会自动工作。
5. **`output` 不是所有协议都具备的能力。** JDWP 不提供程序 stdout 事件；DLV RPC 不直接提供目标 stdout；LLDB/DAP 的 stdout 来自 target/adapter。当前统一的 `output` 命令会在 JDWP/DLV 上永远为空，必须改为能力协商。

## 5. 设计合理性评估

### 5.1 合理之处

- **分层清晰**：`ipc`、`daemon`、`session`、`protocol` 边界明确，远程适配器对命令层透明。
- **会话归属正确**：CLI 每命令新进程，活动会话/线程/帧只能放在 daemon；`attach`/`state` 的方向正确。
- **事件缓冲有界且带 seq**：为跨进程增量消费提供了基础。
- **默认无状态、daemon 可选**：符合“脚本化调试”和“交互式调试”共存的定位。
- **断线即时拒绝**：`onClose` 避免 pending 请求干等 30s，是有效改进。
- **XDG + 占用探测**：安全与单实例方向正确。

### 5.2 不合理之处

#### 5.2.1 把所有协议压缩成同一种事件模型

`DaemonServer.pollLoop` 假设：

- 每个协议都能用 `waitForEvent(timeout)` 长期轮询；
- 轮询与命令请求可以并发访问同一个 client；
- 每次只返回一个事件，且 1000 条混合缓冲足够；
- `STOP_EVENT_TYPES` 对所有协议一致。

这些假设在 JDWP 上全部不成立（事件包被 `readReply` 丢弃、并发 read 抢 socket、timeout 被污染），在 DLV 上只覆盖断点/终止，在 LLDB 上事件类型被粗粒度映射，在 DAP 上则浪费了已有事件队列。

#### 5.2.2 轮询吞吐与背压缺失

每会话每 200ms 只取 1 个事件，约 5 事件/秒；程序输出稍多就会持续积压，1000 条混合容量很快淘汰旧事件。没有 `dropped` 计数、没有批量 drain、没有按类型分区；`Promise.all` 还会被某个慢会话拖住整轮。

#### 5.2.3 游标语义不统一

`await`、`waitForEvent`、`output` 三套游标并存，且都按 session 全局共享：

- 同一事件可被不同消费者重复读取（实测）；
- 多客户端会互相抢游标；
- 首次 `await` 会消费历史 stop，而不是等待新事件；
- `output` 游标与事件游标无关，无法表达“输出被谁消费”。

#### 5.2.4 全局 currentSession 与多会话目标冲突

`attach` 修改 daemon 全局 current；`state/await/output` 未显式带 `sessionId`。两个终端 attach 不同会话时会串。README 宣称多会话，但实现只支持“单用户顺序操作”。

#### 5.2.5 生命周期与运维能力缺失

无自动启动、无 idle timeout、无日志文件、无崩溃恢复、无协议版本握手、无 managed target 的 spawn/kill/reap。daemon 更像“会话缓存进程”，不是可运维的后台服务。

#### 5.2.6 安全边界不足

默认 socket 可能回退 `/tmp`；socket 未显式 `chmod 0600`；`createIpcServer` 在 probe 失败后直接 `unlink` 路径，未校验是否为 socket 文件；白名单仍允许 `setField`/`resume`/`shutdown`；无认证。多用户机器上风险偏高。

#### 5.2.7 序列化与错误模型不完整

`serializeValue` 只处理 Date；白名单中的 `getTypeInfo`、`getThreadBatchInfo` 会返回 `bigint`，JSON 序列化会抛错；循环引用/`undefined`/超 32MB 帧也没有结构化错误。CLI 多数命令失败仍返回 0，自动化不可靠。

## 6. 缺陷清单

### 6.1 P0（阻断，必须先修）

| ID | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P0-1 | CLI/SDK/standalone 未加载协议注册模块 | 注册只在 `src/protocol/index.ts:73-77`；`src/cli/index.ts:22-27`、`src/daemon/standalone.ts:11-13`、`src/index.ts` 均未导入 | `dap debug`、`Debugger.connect`、`--daemon debug` 全部不可用 |
| P0-2 | daemon 子命令被 preAction 误连 | `src/cli/index.ts:220-233` 用叶子命令名判断 `daemon`；`optsWithGlobals()` 合并子命令 `--socket` | `dap --socket X daemon start` 无法启动；`--daemon daemon status` 未启动时直接 `exit 2` |
| P0-3 | 缺少真实入口的进程级测试 | daemon 单测均手动 `registerProtocol("mock")`；e2e 直接 import `protocol/index` | P0-1/P0-2 无法被 CI 发现 |

### 6.2 P1（核心语义与后端可用性）

| ID | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P1-1 | `context` 在 daemon 模式下读本地空状态 | `src/cli/index.ts:797` 用 `sessionManager.getActiveThread()`；`src/session/manager.ts:101-113` 不同步 attach 返回的 state | `dap --daemon context` 报无线程 |
| P1-2 | state/await/output/continue --to 未带 sessionId | `src/cli/index.ts:70,98,557,1087,1133`；`src/daemon/server.ts:191-195` 回退到全局 current | 多会话/多终端串扰 |
| P1-3 | 首次 await 返回历史 stop | `src/daemon/server.ts:354-367`，`awaitCursors` 初始 0；`eventBuffer.ts:110-125` 先查已有事件 | 新进程立即拿到旧事件 |
| P1-4 | 游标不统一，事件可重复消费 | `server.ts:336-367`；实测 waitForEvent 消费 seq=1 后 await 仍返回 seq=1 | CLI/SDK 混用重复或丢失 |
| P1-5 | 请求超时与 await 超时同为 30s | `src/daemon/client.ts:73,105-108`；`src/cli/index.ts:1080` | 默认 await 可能报客户端 timeout，而不是等待超时 |
| P1-6 | JDWP 事件读取与并发访问缺陷 | `src/protocol/jdwp/client.ts:1069-1170` 丢弃非 0x80 包；`:1176-1230` 依赖 readReply；`:1199-1203` 覆盖 timeout 且异常不恢复；多 reader 共享 `packetBuffer` | JDWP daemon await/output 不可用，远程命令超时 |
| P1-7 | DLV/LLDB 事件覆盖不足 | `src/protocol/dlv/client.ts:555-597` 仅 breakpoint/terminated；`src/protocol/lldb/client.ts:768-776` 全部映射为 breakpoint | step/pause/exception 等待不到或语义错误 |
| P1-8 | 事件吞吐不足与输出丢失 | `server.ts:143-153` 每 200ms 1 个事件；`eventBuffer.ts:63-70` 1000 条混合容量 | 高输出必丢，follow 追不上 |
| P1-9 | SDK 断线热循环与 attach 缺失 | `src/sdk/events.ts:100-111` catch 后无延迟；`src/sdk/debugger.ts:202-244` 无 attach，disconnect 销毁会话 | CPU 热循环；跨实例持久不成立 |
| P1-10 | py-debug/debugpy 命名不一致 | `src/protocol/index.ts:76` vs `src/sdk/config/presets.ts:36` | Python 自动检测/显式协议均报未注册 |

### 6.3 P2（产品化与安全）

| ID | 问题 | 证据 |
| --- | --- | --- |
| P2-1 | 无自动启动 / idle timeout / 日志 / 崩溃恢复 | `src/cli/index.ts:977-1073`；`standalone.ts` 无日志与 uncaughtException |
| P2-2 | 无 IPC 协议版本握手 | `src/daemon/protocol.ts:12-27` 无 version 字段 |
| P2-3 | socket 安全不足 | `src/ipc/transport.ts:92-109,197-238`；未 chmod、未校验 socket 类型、可 unlink 普通文件 |
| P2-4 | Windows 绝对路径被改写为 pipe | `src/ipc/transport.ts:92-101` 优先 `isWindows` 分支 |
| P2-5 | 序列化不支持 bigint/循环/undefined | `src/daemon/protocol.ts:101-136`；白名单含返回 bigint 的扩展方法 |
| P2-6 | 命令失败退出码为 0 | CLI 各 `catch` 只 `writeError`，不 `process.exitCode=1` |
| P2-7 | hit-count 未实现 | `src/cli/index.ts:679-684` 仅提示忽略 |
| P2-8 | frame 与 location/eval/inspect 不一致 | `context`/`buildAutoContext` 的 location 取 top frame；`eval`/`inspect` 默认 frame 0 |
| P2-9 | 本地模式 enable/disable 模拟不持久 | `session/manager.ts:289-335` 状态在进程内 |
| P2-10 | launch 未实现 | 仅 LLDB 通过 bridge launch；JDWP/DLV/DAP 无 target/adapter 启动 |
| P2-11 | 多项目共用默认 socket，无隔离 | `resolveSocketPath()` 全局单 socket |
| P2-12 | 测试盲区 | 无进程级、多客户端、JDWP 事件包、高输出、崩溃测试 |

## 7. 修改方案

### 7.0 设计原则

1. **统一 daemon 进程，分后端策略。** 不按协议复制 daemon，而是按后端能力选择 `EventSource` 与 `TargetController`。
2. **attach 与 launch 分离。** `attach` 只持有外部进程连接；`launch` 才由 daemon spawn/kill/reap，并拥有 stdout/stderr。
3. **能力驱动命令。** `await/output/frame` 等命令按 `SessionCapabilities` 暴露；不支持时明确报 `unsupported`，不静默为空。
4. **每会话串行化命令。** 同一 session 的底层协议调用串行执行，避免 JDWP/LLDB 并发读写错配；事件读取独立于命令通道。
5. **显式 sessionId。** IPC 连接在 `attach` 时绑定 session；后续 `state/await/output/invoke` 默认使用连接绑定，不再依赖全局 current。
6. **事件按消费者记账。** 同一连接共享一个消费游标；不同 CLI 进程使用服务端持久游标；SDK 使用每连接独立游标。`output` 是事件流的一个投影，不是独立游标。

### 7.1 第一阶段：解除阻断（P0）

#### Task 1.1 协议注册与启动自检

- 在以下入口显式加载注册模块：
  - `src/cli/index.ts`：`import "../protocol/index.js";`
  - `src/daemon/standalone.ts`：`import "../protocol/index.js";`
  - `src/index.ts` 或 `src/sdk/index.ts`：加载注册模块（或在 `protocol/client.ts` 中集中注册，避免循环依赖）。
- `daemon start` 成功后，`ping` 返回 `protocols: getRegisteredProtocols()`；为空则拒绝启动并输出明确错误。
- `debug` 前检查 `hasProtocol()`，错误信息列出可用协议。
- 统一 `debugpy`/`py-debug`：注册 `py-debug` 为主名，保留 `debugpy` 别名；`detectProtocol`、CLI help、README 同步。

**验收：**

- `dap debug jdwp -p <不可达端口>` 报连接失败，而不是 `not registered`。
- `node dist/cli/index.js --daemon debug jdwp ...` 同样进入连接阶段。
- `Debugger.connect()` 不再报 `not registered`。

#### Task 1.2 daemon 子命令钩子修复

- `preAction` 判断 `actionCommand.parent?.name() === "daemon"`，或直接判断 `actionCommand.name()` 属于 `start/status/stop` 且父命令为 `daemon`。
- 使用未合并子命令选项的全局 opts（例如 `thisCommand.opts()`），避免 `daemon start --socket` 污染 `daemonMode`。
- `daemon start/status/stop` 的 socket 解析优先使用子命令自身选项。

**验收：**

- `dap --socket /tmp/x.sock daemon start` 成功。
- `dap --socket /tmp/x.sock daemon status` 在未启动时提示 “Daemon not running”，退出码 0。
- `dap --daemon daemon stop` 在未启动时提示，不 `exit 2`。

#### Task 1.3 进程级 e2e 基线

- 新增 `tests/e2e/daemon/`：
  - spawn `dist/daemon/standalone.js --socket <tmp>`；
  - 用真实 CLI 进程执行 `daemon start/status/stop`；
  - 执行 `--daemon debug <protocol>`（可用不可达端口，断言错误不是 `not registered`）；
  - 执行 `--daemon sessions`、`attach`、`stop`。
- CI 中至少运行一组不依赖 Java/Go/Python 的进程级用例。

**验收：**

- P0-1/P0-2 回归时 e2e 失败。

### 7.2 第二阶段：会话、事件与后端可用性（P1）

#### Task 2.1 会话绑定与 state 一致性

- `DaemonServer` 为每个 IPC 连接保存 `boundSessionId`；`attach` 设置绑定并返回 `RemoteSessionMeta`。
- `state/await/output/invoke` 的 session 解析顺序：显式 `sessionId` → 连接绑定 → 全局 current（仅兼容旧客户端）。
- CLI `loadSessionState/saveSessionState` 使用当前本地 session ID（attach 后即为 daemon session ID）。
- `registerSession` 接收并初始化 `activeThreadId/activeFrameIndex`；`attach` 返回的 state 直接写入。
- `context` 改用 `loadSessionState()`，不再读本地 `getActiveThread()`。
- `sessions` 返回 `currentSessionId` 和每会话 `mode/status/capabilities`，CLI 用 daemon 的 current 标记。

**验收：**

- 单进程 `dap --daemon thread 1` 后，新进程 `dap --daemon context` 能显示上下文。
- 两个终端 attach 不同 session，`state`/`output` 不串。

#### Task 2.2 统一事件消费语义

- 定义每个连接的 `consumerKey`：
  - CLI 使用稳定 key `cli`（服务端持久游标）；
  - SDK 使用 `sdk:<pid>:<instance>`（每连接独立）。
- 所有读取命令（`await`、`waitForEvent`、`output`）使用同一个 `consumerCursor`，或明确区分并文档化：
  - `await` 只读取 stop 类型；
  - `waitForEvent` 读取任意类型；
  - `output` 读取 output 类型的投影。
  - 三者共享游标，避免同一事件被重复消费。
- `await` 增加 `mode`：
  - `new`（默认）：只等待调用之后产生的事件；
  - `since`：从 `afterSeq` 开始；
  - `all`：允许消费历史（显式选择）。
- 首次 `new` 的水位取 `buffer.latest()?.seq`，避免陈旧事件。
- `DaemonClient.awaitStop` 的请求超时改为 `timeoutMs + margin`，或对 await 请求禁用客户端计时，依赖连接关闭和服务端超时。
- `output` 返回 `{ lines, dropped, supported }`；无 output 能力的会话返回 `supported:false`。

**验收：**

- `dap --daemon await` 在历史 stop 存在时默认不立即返回；`--all` 可读历史。
- `waitForEvent` 消费后 `await` 不重复同一事件。
- `await -t 30000` 不会因客户端 30s 超时先失败。

#### Task 2.3 JDWP 事件读取与并发重构

- 将 JDWP client 改为单一 reader：
  - `socket.on("data")` 只注册一次；
  - 解析完整包：reply（flag 0x80）按 request id 分派到 `pendingReplies`；event（flag 0）解析后进入 `eventQueue`；
  - `waitForEvent` 只消费 `eventQueue`，不直接读 socket；
  - `sendPacket` 分配单调 id，`readReply` 改为 `awaitReply(id)`；
  - 所有命令按 session 串行化（或至少保证单 reader + id 分派）。
- `waitForEventInternal` 的 timeout 用局部变量，不修改 `this.config.timeout`；异常路径不需要恢复。
- 事件队列有界（如 1000），溢出计数并在 `status` 暴露。
- 为 JDWP 事件包增加单元测试：mock server 发送 `flag=0, commandSet=64` 的 Composite 事件，断言 `waitForEvent` 能收到、命令回复不丢失。

**验收：**

- JDWP mock server 发送断点/单步/异常事件，daemon `await` 能收到。
- 并发执行 `threads` 与事件轮询，命令不超时、回复不错配。

#### Task 2.4 DLV / LLDB 事件源适配

- DLV：
  - 不再用每 100ms `getState` 的 `waitForEvent` 作为通用事件源；
  - 根据 `RPCServer.Command` 返回的 `State`、`currentThread`、`exited`、`breakPoint` 映射 stop 原因；
  - 补 step/pause/exception（panic）映射；
  - `output` 在 attach 模式下明确为不支持；launch 模式下由 daemon 捕获 dlv stdout/目标 stdout。
- LLDB：
  - 不再把 `stopped` 一律映射为 breakpoint；使用 LLDB stop reason（breakpoint/step/exception/signal）映射；
  - 若 Python bridge 支持回调，改为事件通知；否则降低轮询频率并批量读取；
  - `output` 仅在 daemon 拥有 target 时捕获。

**验收：**

- DLV 单步停止能被 `await` 识别为 step，不再只等 breakpoint。
- LLDB 单步停止不被误报为 breakpoint。
- `output` 对不支持会话返回明确错误。

#### Task 2.5 吞吐、背压与批量消费

- `EventBuffer` 支持 `pushMany`、`drain(max)`、按类型分区（至少 output 独立 ring）。
- `pollLoop` 改为每会话独立循环，不共享 `Promise.all` 的慢者等待。
- 每次 poll 批量 drain 事件（协议支持时），或缩短轮询间隔并限制并发。
- `status` 增加 `droppedEvents`、`bufferedEvents`、`pollLagMs`。
- `output --follow` 使用长连接/订阅或合理批量拉取，避免固定 60 次。

**验收：**

- 模拟 1000 行/秒输出，`output` 能持续消费或明确报告丢弃计数，不静默丢失。
- 一个慢会话不阻塞其他会话事件。

#### Task 2.6 SDK daemon 生命周期

- `DebuggerEventEmitter.pollLoop` 在连接关闭/连续错误时停止轮询或退避，避免热循环。
- `Debugger` 增加 `attachDaemonSession(sessionId, socketPath?)`；`disconnect` 增加 `{ keepSession?: boolean }`。
- `useDaemon` 支持 `autoStart`（可选），daemon 未启动时给出明确错误或按配置启动。
- `DaemonProtocolClient` 补齐扩展方法或明确能力：`getBreakpointInfo/expandVariable/getTargetMetadata/getTypeInfo/getSymbol/getThreadBatchInfo/supportsFeature`。
- SDK 的 `query.metadata()` 等按 capability 降级。

**验收：**

- daemon 崩溃后 SDK 1s 内停止轮询，CPU 不飙升。
- SDK 可 attach 已有 daemon session；`disconnect({keepSession:true})` 后 session 仍在。

### 7.3 第三阶段：分后端设计与产品化（P2）

#### Task 3.1 SessionBackend / EventSource / TargetController 抽象

新增（建议放在 `src/daemon/backend/`）：

```ts
type SessionMode = "attach" | "launch";
type EventTransport = "push" | "state-poll" | "callback";
type OutputCapability = "protocol" | "managed-stdio" | "none";

interface SessionCapabilities {
  events: string[];          // breakpoint, step, pause, exception, terminated...
  output: OutputCapability;
  reattach: boolean;
  multiclient: boolean;
  launch: boolean;
}

interface EventSource {
  start(emit: (event: DebugEvent) => void): Promise<void>;
  stop(): Promise<void>;
  drain?(max: number): DebugEvent[];
}

interface TargetController {
  spawn(): Promise<{ pid: number; endpoint: string }>;
  terminate(signal?: NodeJS.Signals): Promise<void>;
  onExit(cb: (code: number | null) => void): void;
}
```

- `SessionDescriptor`：`{ id, protocol, mode, backend, capabilities, target, createdAt }`。
- `attach` 返回 descriptor；`sessions` 返回 descriptor 列表。
- `daemon` 进程内按 protocol 选择：
  - JDWP：`PushEventSource`（reader）+ `ExternalTarget`；
  - DLV：`StatePollEventSource`（低频/命令结果）+ `ExternalTarget` 或 `ManagedTarget`；
  - LLDB：`CallbackEventSource`（bridge）+ `ManagedTarget`（已有）；
  - DAP：`PushEventSource`（transport queue）+ `ExternalTarget` 或 `ManagedAdapter`。

#### Task 3.2 launch 支持

- JDWP：`spawn(java, ["-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0", ...])`，解析 stderr 端口；daemon 持有 child。
- DLV：`spawn(dlv, ["exec", binary, "--headless", "--api-version=2", "--listen=127.0.0.1:0", "--accept-multiclient", ...])`，解析端口；daemon 捕获 stdout/stderr。
- DAP：`spawn(debugpy, ["--listen", "127.0.0.1:0", ...])` 或 js-debug adapter；解析端口。
- LLDB：复用现有 bridge `launch`。
- 统一 `ManagedTarget`：端口分配、日志文件、SIGTERM→SIGKILL、进程组清理、退出事件、孤儿检测。
- `stop` 命令增加 `--kill`（仅 launch 模式）；daemon 停止时按配置清理 managed 子进程。

#### Task 3.3 生命周期与版本

- `daemon start` 支持 `--daemon=auto`（SDK/CLI 自动启动）与 `--idle-timeout`。
- daemon 日志写入 `$XDG_STATE_HOME/cli-debugger/daemon.log` 或 `--log`。
- `standalone` 注册 `uncaughtException`/`unhandledRejection`，记录后优雅停止。
- IPC 增加 `protocolVersion` 与 `hello`：
  - 客户端连接先握手；版本不匹配时提示重启 daemon；
  - 不自动杀旧 daemon，除非用户显式 `--restart`。
- `status` 增加 `version`、`startedAt`、`idleSince`、`protocols`、`droppedEvents`。

#### Task 3.4 安全

- `createIpcServer`：`fs.lstat` 校验现有路径是 socket；不是则拒绝；创建后 `chmod 0600`（POSIX）。
- 默认目录：`XDG_RUNTIME_DIR` 私有目录；无 XDG 时在 `os.tmpdir()` 下创建 `cli-debugger-<uid>` 并 `0700`，而不是直接用公共 tmp。
- `--socket` 路径限制在允许目录（可用 `--allow-any-socket` 覆盖）。
- 可选 token：`$XDG_RUNTIME_DIR/cli-debugger/token`，客户端连接后认证；或依赖 socket 权限并文档化。
- Windows：`resolveSocketPath` 先判断绝对路径/盘符，再判断裸名；不要给绝对路径加 pipe 前缀。
- `INVOKE_WHITELIST` 按 session capability 收窄（例如只读会话不允许 `setField`）。

#### Task 3.5 序列化、错误与退出码

- `serializeValue` 支持：
  - `bigint` → `{__bigint:"..."}`，反序列化还原；
  - `undefined` → 显式标记或省略并文档化；
  - 循环引用检测，返回结构化错误；
  - 帧大小预检，超限返回 `response_too_large` 而不是断连。
- 所有 CLI 命令失败设置 `process.exitCode = 1`；`await` 超时使用专用退出码（如 3），便于脚本区分。
- `DaemonError` 保留 `code`，CLI JSON 输出包含 `{error:{code,message}}`。

#### Task 3.6 功能补齐

- `hit-count`：JDWP `CountFilter`、DLV `hitCond`、LLDB `ignoreCount`；不支持时明确 `unsupported`。
- `frame`：活动帧同时影响 `location`、`sourceContext`、`locals`、`eval`、`inspect`；校验帧深度。
- 本地模式 `break enable/disable`：可选用本地状态文件持久化，或明确只支持 daemon 模式。
- `launch` 与 `attach` 在 CLI help/README 中区分。
- `sessions` 展示 mode/capabilities/current。

### 7.4 修复顺序与依赖

```text
Task 1.1 协议注册 ─┬─> Task 1.3 进程 e2e
Task 1.2 daemon 钩子 ┘

Task 2.1 会话绑定 ──> Task 2.2 事件语义 ──> Task 2.5 吞吐
Task 2.3 JDWP ──────┘
Task 2.4 DLV/LLDB ──┘
Task 2.6 SDK ───────┘

Task 3.1 Backend 抽象 ──> Task 3.2 launch ──> Task 3.3 生命周期
Task 3.4 安全
Task 3.5 序列化/退出码
Task 3.6 功能补齐
```

## 8. 测试计划

| 层级 | 内容 | 目标 |
| --- | --- | --- |
| 单元 | EventBuffer、序列化、session 绑定、游标、capability | 组件语义 |
| 组件 | mock EventSource（push/state-poll/callback） | 分后端策略 |
| 协议集成 | JDWP mock server 发送 event packet；DLV mock state 序列；LLDB fake bridge；DAP mock adapter | 真实事件通道 |
| 进程 e2e | spawn standalone + 真实 CLI 进程；start/status/stop/attach/debug/sessions | P0 回归 |
| 多客户端 | 两个 CLI 进程 attach 不同 session；并发 await/output/state | 会话隔离 |
| 混沌 | daemon 崩溃、socket 被删、客户端断线、慢会话 | 失败快速、无热循环 |
| 性能 | 1000 行/秒 output；100 事件/秒；多会话 | 不静默丢失，有背压 |
| 安全 | socket 权限、非 socket 路径、绝对路径、白名单收窄 | 无任意文件删除/越权 |

## 9. 验收标准

1. `dap debug jdwp`、`dap --daemon debug jdwp`、`Debugger.connect()` 均不再报 `not registered`。
2. `dap --socket <path> daemon start/status/stop` 全部可用。
3. 新进程 `dap --daemon context` 可用；两个会话的 state/output/await 不串。
4. `await` 默认只等新事件；`waitForEvent` 与 `await` 不重复同一事件；30s await 不因客户端超时先失败。
5. JDWP mock 事件能被 daemon 收到；JDWP 命令与事件轮询并发不超时。
6. DLV 单步/暂停/panic 可被 await 识别；LLDB 单步不被误报为断点。
7. `output` 对无能力会话返回 `unsupported`，对有 stdout 能力的 launch 会话可消费；高输出有丢弃计数或背压。
8. daemon 崩溃后 CLI/SDK 快速失败；SDK 不热循环。
9. socket 权限为 0600（POSIX）；非 socket 路径不会被 unlink；Windows 绝对路径不变形。
10. `npm run typecheck`、`npm run build`、`npm run test:unit`、进程级 e2e 全绿。

## 10. 风险与迁移

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| JDWP reader 重写 | 影响所有 JDWP 命令与事件 | 先补 mock 事件测试，再替换 readReply；保留旧路径开关 |
| 协议注册副作用 | `protocol/index` 导入所有实现，可能增加启动时间/循环依赖 | 在 `protocol/client` 集中注册；入口只 import 一个注册模块 |
| 旧 daemon 兼容 | 新 CLI 连接旧 daemon 可能 unknown command | `hello` 版本握手；提示 `dap daemon stop` 或 `--restart` |
| socket 目录变更 | 从 `/tmp` 迁到 XDG 后旧 socket 残留 | 启动时探测旧默认路径并提示；不自动删除 |
| DLV output 能力 | RPC 不提供目标 stdout | 明确 capability；仅 launch 模式捕获 |
| launch 安全 | 子进程参数/环境/工作目录 | 使用 `spawn` 数组参数，禁止 shell；环境白名单；进程组清理 |
| 多客户端语义 | CLI/SDK 共享 session | 每连接 consumerKey；文档化共享/独立策略 |

## 11. 附录：复现与证据

### 11.1 关键复现命令

```bash
npm install
npm run build

# 入口注册为空
node --input-type=module -e "import('./dist/cli/index.js').then(async () => { const {getRegisteredProtocols} = await import('./dist/protocol/client.js'); console.log(getRegisteredProtocols()); })"

# 本地/daemon debug 失败
node dist/cli/index.js debug jdwp -p 1
node dist/cli/index.js daemon start
node dist/cli/index.js --daemon debug jdwp -p 1
node dist/cli/index.js --daemon sessions
node dist/cli/index.js daemon stop

# daemon 子命令被 preAction 误连
node dist/cli/index.js --socket /tmp/x.sock daemon start
node dist/cli/index.js --socket /tmp/none.sock daemon status
```

### 11.2 测试盲区

- 所有 daemon 单测手动注册 `mock`，不覆盖真实入口。
- e2e 直接 `import src/protocol/index.js`，绕过 CLI/SDK 注册链。
- 无进程级 CLI/daemon 测试。
- 无 JDWP 事件包（flag=0）测试。
- 无多客户端/多会话隔离测试。
- 无高输出/背压测试。
- 无 daemon 崩溃/断线测试。
- 无 socket 权限/路径安全测试。

### 11.3 与参考实现的差异

| 能力 | 当前实现 | 建议 |
| --- | --- | --- |
| 自动启动 | 无 | `--daemon=auto` / SDK `autoStart` |
| 空闲退出 | 已实现 `--idle-timeout`（默认关闭） | 可设默认 10 分钟 |
| 日志 | `stdio: ignore` | 日志文件 + 轮转 |
| 协议版本 | 已实现 `hello` 握手 | 版本不匹配时提示重启 |
| launch | 仅 LLDB | JDWP/DLV/DAP 按后端实现 |
| output | 已按协议返回 `supported`（DAP 可用） | managed-stdio 捕获 |
| 事件模型 | 已修正 JDWP reader、DAP drain、DLV 状态去重 | 正式 EventSource 抽象 |
| 多客户端 | 连接绑定 session + 全局 current 仅用于展示 | consumerKey 持久化 |

## 12. 本次补丁实现状态

### 12.1 已实现

| 范围 | 内容 | 主要文件 |
| --- | --- | --- |
| P0 | CLI/SDK/standalone 入口加载协议注册；`py-debug` 别名；daemon 子命令钩子修复；自定义 `--socket` 可用 | `src/cli/index.ts`、`src/daemon/standalone.ts`、`src/index.ts`、`src/protocol/index.ts` |
| P1 | 连接绑定 session；`state/await/output/invoke/stop` 使用绑定或显式 sessionId；attach 同步活动线程/帧；`context` 读 daemon state | `src/daemon/server.ts`、`src/session/manager.ts`、`src/cli/index.ts`、`src/daemon/remoteProtocol.ts` |
| P1 | `await` 增加 `new/since/all`；默认 CLI 只等新事件；`--all` 读历史；新增 `seq`/`latestSeq`；请求超时大于 await 超时 | `src/daemon/protocol.ts`、`src/daemon/client.ts`、`src/daemon/server.ts`、`src/cli/index.ts` |
| P1 | JDWP 改为单 reader：回复按队列分派、事件包不再丢弃、命令串行化、`waitForEvent` 不再读 socket、空闲 socket 超时关闭 | `src/protocol/jdwp/client.ts` |
| P1 | DLV 去重停止事件并识别 step/pause/exception；LLDB 使用 stop reason 映射；DAP 支持批量 drain | `src/protocol/dlv/client.ts`、`src/protocol/lldb/client.ts`、`src/protocol/dap/client.ts` |
| P1 | SDK 轮询失败退避；支持 attach 已有 daemon 会话；`disconnect({keepSession})`；远程扩展方法补齐 | `src/sdk/events.ts`、`src/sdk/debugger.ts`、`src/daemon/remoteProtocol.ts` |
| P2 | IPC 协议版本 `hello` 握手；`status` 返回版本/协议/当前会话/idle | `src/daemon/protocol.ts`、`src/daemon/client.ts`、`src/daemon/server.ts` |
| P2 | 私有 socket 目录 0700、socket 0600、非 socket 路径拒绝；Windows 绝对路径不再被改写为 pipe | `src/ipc/transport.ts` |
| P2 | 序列化支持 bigint/undefined/循环；帧大小预检；命令失败退出码 1、await 超时退出码 3 | `src/daemon/protocol.ts`、`src/ipc/transport.ts`、`src/cli/formatter.ts`、`src/cli/index.ts` |
| P2 | `daemon start --idle-timeout`；standalone 捕获未处理异常并优雅停止；frame 选择影响 location/source/eval/inspect；output 按协议能力返回 `supported` | `src/daemon/server.ts`、`src/daemon/standalone.ts`、`src/cli/index.ts` |
| 测试 | 新增协议注册、JDWP reader、daemon 绑定/await new/seq/序列化、socket 权限与路径校验测试 | `src/protocol/__tests__/registry.test.ts`、`src/protocol/jdwp/__tests__/reader-dispatch.test.ts`、`src/daemon/__tests__/hardening.test.ts`、`src/ipc/__tests__/transport.test.ts` |

### 12.2 未实现（后续独立阶段）

- **launch 管理**：JDWP/DLV/DAP 的目标/adapter 启动、端口解析、日志捕获、进程组清理。当前仅 LLDB 通过 bridge launch。
- **Backend/TargetController 抽象**：本次已按后端修正事件获取方式，但尚未把 `SessionBackend`/`EventSource`/`TargetController` 抽成正式接口。
- **hit-count**：CLI 仍提示不支持；JDWP CountFilter、DLV hitCond、LLDB ignoreCount 未接入。
- **日志轮转、自动启动、token 认证、多项目 socket 隔离**。
- **DLV/LLDB 的 managed stdout 捕获**：`output` 目前仅 DAP 返回 supported。

### 12.3 验证结果

- `npm run typecheck`：通过。
- `npm run build`：通过。
- `npm run test:unit`：59 个测试文件、896 个用例全部通过。
- 进程级验证：
  - `dap daemon start --socket <path>` 成功；`dap --socket <path> debug jdwp -p 1` 报连接失败而不是 `not registered`。
  - `dap --daemon --socket <path> debug`、`sessions`、`daemon status/stop` 正常。
  - `dap daemon start --socket <path> --idle-timeout 500` 空闲后自动退出。
  - `import "cli-debugger"` 后协议注册表包含 `jdwp/dlv/lldb/debugpy/py-debug/js-debug`，SDK 不再报 `not registered`。