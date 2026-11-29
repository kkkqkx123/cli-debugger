# Daemon 集成问题清单与修复方案

> 分析基线：`main@68902e0`（2026-11-28，`update daemon integration 3`）。
> 分析范围：`src/daemon`、`src/ipc`、`src/session`、`src/cli`、`src/sdk`、`src/protocol`。
> 验证环境：Node.js v22.11.0、npm 10.9.0、Linux。
>
> 本文件在 `2026-11-28-daemon-integration-analysis-and-fix-plan.md` 的基础上，补充运行时实测发现的缺陷，并给出本次实施范围与验收标准。

## 1. 结论

daemon 的分层与“会话托管 + 远程协议适配”方向正确，CLI/SDK/standalone 三个入口的注册与 attach 链路已经打通。但当前实现仍存在四类硬伤：

1. 断线会话会让 daemon 事件循环饥饿，进程整体失去响应（P0）。
2. 事件游标按会话共享，导致多客户端分食事件、`await` 隐藏中间事件、并发 `await` 重复投递（P1）。
3. `output` 的数据形状与 DAP 事件不一致，实际输出 `[object Object]`；终止事件未入队，`await` 等不到程序结束（P1）。
4. 部分已宣称能力未兑现：`await --all` 重放历史、`stop <session-id>` 误报成功、超大响应退化为客户端超时、launch/hit-count/日志/自动启动缺失（P1/P2）。

结论：**先修 P0 与 P1，使 daemon 在真实断线、多客户端和自动化场景下可预测；launch 与产品化能力作为后续独立阶段。**

## 2. 运行时实测证据

| 编号 | 复现 | 结果 |
| --- | --- | --- |
| R1 | 创建 `waitForEvent` 立即抛错的会话 | daemon 进程 CPU 96.3%，500ms 定时器不触发，`daemon status` 2s 超时并误报 not running |
| R2 | 两个客户端 attach 同一会话后各调用 `waitForEvent` | 分别拿到 seq1、seq2，事件被分食 |
| R3 | buffer 中先有 `thread` seq1、`breakpoint` seq2，客户端 A `await` 命中 seq2 | 客户端 B 的 `waitForEvent` 返回 null，seq1 被隐藏 |
| R4 | 两个客户端并发 `await` 同一会话 | 两者都收到 seq1，重复投递 |
| R5 | 连续两次 `await --all` | 两次都返回同一最旧 stop（seq3），不消费历史 |
| R6 | 推送 DAP 形状的 output 事件 `{data:["hello"],stream:"stdout"}` | `output.lines` 为 `["[object Object]"]` |
| R7 | `invoke` 返回 33MB 结果 | 客户端 2999ms 后报 `timeout`，而不是 `response_too_large` |
| R8 | daemon 有两个会话时执行 `dap --socket S stop <非当前会话>` | 输出 “Session ... stopped” 且 rc=0，但 sessions 仍显示该会话 running |

## 3. 问题清单

### 3.1 P0（阻断）

| ID | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| P0-1 | `pollSession` 捕获异常后不等待、不退避 | `src/daemon/server.ts:169-193` | 断线会话导致微任务风暴，事件循环饥饿，daemon 全部命令无响应 |
| P0-2 | 断线会话仍留在轮询集合 | `server.ts:158-167` + `manager.getActiveSessions()` | 每轮继续触发失败，无法自愈 |

### 3.2 P1（核心语义与正确性）

| ID | 问题 | 位置 | 影响 |
| --- | --- | --- | --- |
| P1-1 | `eventCursor` 为会话级、被所有连接共享 | `server.ts:59-63,425-441` | 多客户端/CLI+SDK 互相分食事件 |
| P1-2 | `await` 命中后推高 `eventCursor` | `server.ts:255-267` | 其他消费者跳过中间非 stop 事件 |
| P1-3 | 并发 `await` 广播同一 stop | `eventBuffer.ts:148-162` | 多终端重复消费 |
| P1-4 | `await --all` 固定 `afterSeq=0` | `server.ts:456-458` | 每次都重放最旧历史，不能顺序消费 |
| P1-5 | DAP stopped 全部映射为 breakpoint | `src/protocol/dap/client.ts:1321-1360` | step/pause/exception 无法区分，await/run-to 误判 |
| P1-6 | DAP terminated 只设 connected=false，不入队 | `dap/client.ts:1388-1390` | await 等不到程序结束 |
| P1-7 | DAP output 事件 data 为 `{data,stream}` | `dap/client.ts:1363-1383` | daemon/CLI output 输出 `[object Object]` |
| P1-8 | `STOP_EVENT_TYPES` 不含 terminated/vm_death | `src/daemon/eventBuffer.ts:13-21` | DLV/JDWP/LLDB 程序结束无法被 await 捕获 |
| P1-9 | CLI `stop <session-id>` 只操作本地映射 | `src/cli/index.ts:397-413` | 对非当前会话误报成功 |
| P1-10 | 超大响应在 `conn.send` 内抛错被吞 | `src/daemon/server.ts:203-207` + `src/ipc/transport.ts:28-36` | 客户端超时，自动化无法区分失败原因 |
| P1-11 | `frame` 不校验栈深度 | `src/cli/index.ts:791-817` | 越界帧导致 locals/context 报错 |

### 3.3 P2（产品化与可用性）

| ID | 问题 | 位置 |
| --- | --- | --- |
| P2-1 | `daemon start` 使用 `stdio: "ignore"`，无日志 | `src/cli/index.ts:1050-1053` |
| P2-2 | `daemon start` 对版本不匹配/无响应 daemon 提示不明确 | `src/cli/index.ts:1028-1040` |
| P2-3 | `output --follow` 固定 60 次、忽略 timeout、无 Ctrl+C 处理 | `src/cli/index.ts:1178-1267` |
| P2-4 | 无 `dropped` 计数，status 只有 bufferedEvents | `src/daemon/eventBuffer.ts`、`server.ts:298-311` |
| P2-5 | JDWP/DLV/DAP 的 `--program/--attach/--pid` 静默无效 | `src/cli/index.ts:339-356` |
| P2-6 | 无 launch / managed stdout / hit-count / 自动启动 / 认证 / 多项目隔离 | 已在既有计划 12.2 列为后续 |

## 4. 修复方案

### 阶段 0：基线与文档

- 保留现有 896 个单元测试全绿作为基线。
- 新增本文件，后续在同一文件记录实施状态。

### 阶段 1（P0）：断线隔离与轮询退避

**修改：**

- `DaemonServer.pollSession`：
  - 每轮先检查 `client.isConnected()`；为 false 时 `await sleep(pollIntervalMs)` 后返回，不再调用 `waitForEvent`。
  - `waitForEvent` 抛错时记录 `pollErrors`/`lastPollError`，并 `await sleep(pollIntervalMs)` 后返回。
- `status` 增加 `pollErrors`、`lastPollErrors`。
- `DaemonServer.stop` 清理错误状态。

**验收：**

- 断线会话存在时，daemon 的 50ms 定时器仍能触发，`status` 正常响应，CPU 不再持续高位。
- 正常会话的事件轮询不受影响。

### 阶段 2（P1）：消费者级事件游标与 await 语义

**修改：**

- `eventCursor` 改为“连接级”：
  - `WeakMap<IpcConnection, Map<sessionId, seq>>`；无连接时回退会话级，用于兼容内部调用。
  - `waitForEvent` 只读写当前连接的游标。
  - `await` 不再修改 `eventCursor`；删除 `recordEventCursor` 对 await 的影响。
- `await` 保持会话级 `awaitCursors`（CLI 跨进程共享），并增加 per-session 串行锁：
  - 同一会话的并发 await 顺序执行；第二个请求在第一个完成后重新读取水位。
  - 锁内使用剩余 timeout，保证总时长不超过调用方 timeout。
- `mode=all`：从 `awaitCursors`（初始 0）开始消费，命中后推进游标；连续调用按顺序消费历史。
- `mode=new`：仍以 `buffer.latest()` 为起点；命中后推进 `awaitCursor`。
- `mode=since`：使用 `awaitCursor`；显式 `afterSeq` 不推进服务端游标。

**验收：**

- 两个客户端 attach 同一会话，`waitForEvent` 各自从自己的游标消费，不再分食。
- 客户端 A `await` 命中 stop 后，客户端 B 仍能读取该 stop 之前的 thread/output 事件。
- 两个并发 `await` 不会返回同一事件；一个命中，另一个继续等待/超时。
- 连续两次 `await --all` 返回不同历史 stop（若存在）。

### 阶段 3（P1）：协议事件与 output

**修改：**

- `BaseDAPClient.handleStoppedEvent` 按 `reason` 映射：
  - `breakpoint`/`entry`/`data breakpoint` → `breakpoint`
  - `step`/`next`/`stepIn`/`stepOut` → `step`
  - `pause` → `pause`
  - `exception` → `exception`
  - 其他 → `stopped`
- `handleTerminatedEvent` 入队 `terminated` 事件后再置 `connected=false`。
- `handleOutputEvent` 的 `data` 改为 `string[]`（与 SDK OutputEvent 一致）。
- `STOP_EVENT_TYPES` 增加 `terminated`、`vm_death`。
- `DaemonServer.output` 兼容两种 output 形状：
  - 字符串 / 字符串数组；
  - `{data: string|string[], stream}`。
- `output` 返回 `dropped`；CLI 显示丢弃提示。
- CLI `await` 命中 `terminated`/`vm_death` 时只输出事件，不构建上下文。

**验收：**

- DAP 的 step/pause/exception stop 能被 await 区分。
- DAP terminated 能被 await 立即返回。
- DAP output 返回真实文本，不再是 `[object Object]`。
- DLV/JDWP/LLDB 程序结束能被 await 捕获（按各自事件映射）。

### 阶段 4（P1）：会话操作与大帧

**修改：**

- CLI `stop` 在 daemon 模式直接发送 `DaemonCommands.stop`（带 sessionId），不依赖本地映射；不存在时报错并退出 1。
- `DaemonServer.handleConnectionMessage` 在 `conn.send` 失败时尝试发送小型错误响应（`response_too_large`），避免客户端等超时。
- CLI `frame` 校验帧索引范围（基于当前线程栈），越界报错。
- JDWP/DLV/DAP 使用 `--program` 时输出明确提示：这些协议仅支持 attach，需自行启动目标/adapter。

**验收：**

- `dap --socket S stop <非当前会话>` 后 sessions 不再包含该会话。
- 33MB 响应返回 `response_too_large`，而不是客户端 timeout。
- `frame 99` 在栈深度不足时报错，不写入非法状态。

### 阶段 5（P2）：可运维性

**修改：**

- `daemon start` 将 standalone 的 stdout/stderr 写入
  `$XDG_STATE_HOME/cli-debugger/daemon.log`（无 XDG 时 `~/.local/state/...`），目录 0700。
- `daemon start` probe 失败时区分：
  - `protocol_mismatch`：提示重启 daemon；
  - `timeout`：提示 daemon 存在但无响应，需手动停止。
- `output --follow` 改为持续到 SIGINT，轮询间隔使用 `--timeout`（默认 500ms），本地模式同样处理。
- `status` 增加 `droppedEvents`、`pollErrors`；CLI 输出协议列表与当前会话。

**验收：**

- daemon 崩溃/异常后日志文件包含错误栈。
- daemon 卡死时 `daemon start` 给出“存在但无响应”的明确提示。
- `output --follow` 可按 Ctrl+C 退出，不再固定 60 秒。

### 阶段 6：测试与验证

**新增/更新测试：**

- 断线会话不饿死事件循环（poll 错误退避）。
- 多连接 `waitForEvent` 独立游标、await 不隐藏中间事件、并发 await 不重复、all 顺序消费。
- DAP stop reason 映射、terminated 入队、output 形状。
- 大帧 `response_too_large`。
- stop 任意 session（server 层）。
- 更新受影响的 await cursor / output 测试。

**验证命令：**

```bash
npm run typecheck
npm run test:unit
npm run build
```

**进程级验证：**

- `daemon start/status/stop`、`--socket` 根/子命令。
- mock daemon：断线会话、双客户端、并发 await、output、大帧。
- CLI `stop <非当前会话>`。

## 5. 本次实施范围

本次落地阶段 1-5 中可在无真实调试后端环境下验证的部分：

- 阶段 1、2、3、4 全部；
- 阶段 5 的日志、启动提示、output follow、status 信息；
- 阶段 6 的单元测试与进程级探针。

不在本次范围：

- `SessionBackend/EventSource/TargetController` 正式抽象；
- JDWP/DLV/DAP 的 launch 与 managed stdout；
- hit-count；
- token 认证与多项目 socket 隔离；
- 自动启动（显式 `daemon start` 仍是默认方式）。

## 6. 决策记录

| 决策 | 理由 |
| --- | --- |
| `eventCursor` 改为连接级，`awaitCursor` 保持会话级 | CLI 每命令新进程，需要跨进程水位；SDK 每连接独立，需要独立游标 |
| `await` 不再推进 `eventCursor` | 避免一个消费者隐藏另一个消费者的事件 |
| 并发 await 串行化 | 服务端广播会重复投递，串行化后第二个请求自然等待下一个 stop |
| `all` 从 awaitCursor 消费 | 使 `--all` 真正可顺序读取历史，而不是每次重放 |
| output 同时兼容字符串/数组/对象形状 | 不改变协议事件契约的前提下修复 DAP 输出 |
| 大帧在发送失败时回写小型错误 | 客户端能拿到结构化错误，不依赖 30s 超时 |
| 日志写入 XDG state 目录 | 不新增依赖，便于排查 daemon 崩溃 |
| 不自动启动 daemon | 保持现有显式生命周期，避免隐式后台进程 |

## 7. 实施状态（2026-11-28）

### 7.1 已完成

| 阶段 | 内容 | 主要文件 |
| --- | --- | --- |
| 阶段 1 | 断线会话不再调用 `waitForEvent`；轮询异常后按 `pollIntervalMs` 退避；status 暴露 pollErrors/lastPollErrors | `src/daemon/server.ts` |
| 阶段 2 | `waitForEvent` 改为连接级游标；`await` 不再推进 event 游标；并发 await 按会话串行；`all` 模式顺序消费历史 | `src/daemon/server.ts` |
| 阶段 3 | DAP stop reason 映射；terminated 入队；output 数据改为字符串数组；output 兼容历史对象形状；STOP 类型增加 terminated/vm_death；CLI await 对终止事件不构建上下文 | `src/protocol/dap/client.ts`、`src/daemon/eventBuffer.ts`、`src/daemon/server.ts`、`src/cli/index.ts` |
| 阶段 4 | CLI stop 直接请求 daemon 并校验 session 存在；超大响应回写 `response_too_large`；frame 校验栈深度；非 LLDB 协议使用 --program 时明确提示 | `src/cli/index.ts`、`src/daemon/server.ts` |
| 阶段 5 | daemon 日志写入 XDG state 目录（0600）；start 区分版本不匹配/无响应；output --follow 持续到 SIGINT；status 显示协议/当前会话/丢弃事件/轮询错误 | `src/cli/index.ts` |
| 阶段 6 | 新增 daemon 修复测试与 DAP 事件映射测试 | `src/daemon/__tests__/remediation.test.ts`、`src/protocol/dap/__tests__/event-mapping.test.ts` |

### 7.2 验证结果

- `tsc --noEmit`：通过。
- `tsc -p tsconfig.build.json`：通过。
- `vitest run src`：61 个测试文件、910 个用例全部通过。
- 进程级探针（`/tmp/verify-daemon.mjs`）：
  - 连接级 waitForEvent：PASS；
  - await 不隐藏中间事件：PASS；
  - 并发 await 不重复：PASS；
  - all 顺序消费：PASS（1/2/null）；
  - DAP output 形状：PASS（`["hello\n"]`）；
  - 超大响应：PASS（`response_too_large`，184ms）；
  - 轮询异常不饿死事件循环：PASS。
- CLI 进程级：
  - 双会话 daemon 中 `stop <非当前会话>` 成功后 sessions 仅剩另一会话；
  - `stop <不存在会话>` 返回 rc=1；
  - `daemon start` 输出日志路径，日志文件权限 0600；
  - `daemon status` 显示 Protocols/Dropped events/Current。

### 7.3 未完成（后续阶段）

- `SessionBackend/EventSource/TargetController` 正式抽象。
- JDWP/DLV/DAP 的 launch 与 managed stdout 捕获。
- hit-count。
- token 认证、多项目 socket 隔离、自动启动。
- 进程级 e2e 测试纳入 CI（当前以本地探针验证）。
