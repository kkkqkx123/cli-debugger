# Daemon IPC 协议规范（对外契约）

> 本文档是第三方语言客户端实现 daemon IPC 的唯一依据。协议版本 `PROTOCOL_VERSION = 1`，见 `src/daemon/protocol.ts`；版本不兼容时不做迁移，一律以 `protocol_mismatch` 拒绝。官方参考实现：TypeScript `src/daemon/client.ts` 与 Python `clients/python/`。

## 1. 总览

daemon 是常驻调试服务：托管调试会话、按会话缓冲事件、对外提供 length-prefixed JSON 帧 IPC。传输层使用 Unix domain socket（POSIX）或命名管道（Windows）。

```
┌─────────┐  hello/token 握手   ┌──────────────┐
│ Client  │ ──────────────────▶ │    Daemon    │
│ (任意语言)│ ◀────────────────── │ (Node 常驻)  │
└─────────┘  request/response   └──────────────┘
```

## 2. 端点解析

按以下顺序确定端点（与 `resolveSocketPath` 一致）：

1. 显式传入的 socket 路径；裸名（不含 `/` 与 `\`）展开到默认目录；
2. 环境变量 `CLI_DEBUGGER_SOCK`；
3. 环境变量 `CLI_DEBUGGER_PROJECT`（项目隔离名：POSIX 为 `<默认目录>/cli-debugger-<slug>.sock`，Windows 为命名管道 `\\.\pipe\cli-debugger-<slug>`）；
4. 平台默认：
   - POSIX：`$XDG_RUNTIME_DIR/cli-debugger-daemon.sock`，无 `XDG_RUNTIME_DIR` 时 `$TMPDIR/cli-debugger-<uid>/cli-debugger-daemon.sock`（目录权限 0700，socket 文件 0600）；
   - Windows：命名管道 `\\.\pipe\cli-debugger-daemon`。

POSIX 下显式路径若不含分隔符，同样展开到默认目录。

### Token 文件

默认（无 `--no-auth`）daemon 启动时生成 64 字符 hex 随机 token，写入：

- POSIX：`<socket 路径>.token`；
- Windows：`<默认目录>/<管道名 slug>.token`（见 `pipeTokenFileName`）。

文件权限 0600，daemon 退出时清理。客户端读取该文件并在握手时回传。

## 3. 帧格式

```
┌──────────────┬──────────────────────────┐
│ 4 字节大端长度 │ UTF-8 编码的 JSON 载荷    │
└──────────────┴──────────────────────────┘
```

- 载荷上限 32 MB（`MAX_FRAME_SIZE`），超限服务端丢弃连接状态并报错；
- 流式读取方必须处理跨 chunk 的半帧与单 chunk 多帧；
- 一请求一响应，无服务端主动推送帧（事件一律经命令拉取）。

## 4. 握手

连接建立后第一条请求必须是 `hello`：

```json
→ {"id":1,"command":"hello","params":{"protocolVersion":1,"token":"<hex>"}}
← {"id":1,"ok":true,"result":{"protocolVersion":1,"protocols":["jdwp","dlv","lldb","debugpy","py-debug","js-debug"]},"seq":0}
```

- `protocolVersion` 不等于 `1` → 错误码 `protocol_mismatch`；
- 启用了 token 而未回传或不匹配 → 错误码 `unauthorized`（服务端使用常数时间比较）；
- 握手超时建议 5s（TS 客户端取 `min(requestTimeout, 5000)`）；
- 响应中的 `protocols` 是已注册协议名全集，包含惰性注册的协议。

## 5. 请求 / 响应封套

请求（`IpcRequest`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number | 客户端自增 id，响应按此回填；必须为 number |
| `command` | string | 命令名 |
| `params` | object（可选） | 命令参数 |
| `sessionId` | string（可选） | 顶层会话寻址 |

会话解析优先级：`req.sessionId` → `params.sessionId` → 连接绑定的会话（`debug`/`attach` 成功后绑定该连接）→ daemon 当前会话。

响应（`IpcResponse`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | number | 回显请求 id |
| `ok` | boolean | 成功为 true |
| `result` | any（可选） | 成功结果 |
| `error` | object（可选） | `{ code, message, errorType?, errorCode?, context? }` |
| `seq` | number（可选） | 该会话事件缓冲的最新序号（水位） |

`error` 扩展字段：当失败源自协议层 `APIError` 时，附带 `errorType`（InputError/ConnectionError/ProtocolError/CommandError/InternalError）、`errorCode`（数字）、`context`（对象）。普通 daemon 层错误只有 `code`/`message`。

### 值序列化标签

结果值经 `serializeValue` 处理，JSON 无法表达的原生类型被替换为带标签对象，客户端应递归还原：

| 标签 | 形态 | 还原为 |
| --- | --- | --- |
| `__date` | `{ "__date": "<ISO 8601>" }` | 日期时间对象 |
| `__bigint` | `{ "__bigint": "123" }` | 64 位以上整数（Python 直接 `int`） |
| `__undefined` | `{ "__undefined": true }` | 无值（Python 还原为 `None`） |
| `__cycle` | `{ "__cycle": true }` | 循环引用占位（还原为 `None`） |

## 6. 命令参考

### 无会话命令

| 命令 | params | result | 说明 |
| --- | --- | --- | --- |
| `ping` | - | `{ pong:true, pid, uptimeMs, socketPath }` | 存活探测 |
| `status` | - | 见下 | 全量状态快照 |
| `sessions` | - | `SessionInfo[]` | 会话列表 |
| `shutdown` | - | `{ shuttingDown:true }` | 停止 daemon（异步生效） |
| `debug` | `{ config: DebugConfig }` | `{ sessionId, protocol, languages, connected, capabilities }` | 托管启动目标并创建会话；成功后绑定当前连接 |
| `attach` | `{ sessionId? }` | `{ sessionId, protocol, languages, connected, host, port, config, activeThreadId, activeFrameIndex, capabilities }` | 绑定既有会话到当前连接 |
| `stop` | `{ sessionId? }` | `{ stopped: "<id>" }` | 关闭会话 |

`status.result` 含：`socketPath/pid/uptimeMs/protocolVersion/protocols/currentSessionId/idleTimeoutMs/sessions/bufferedEvents/droppedEvents/pollErrors/lastPollErrors/sessionCapabilities`，以及扩展域状态（如 `perf`）。

### 会话命令

| 命令 | params | result | 说明 |
| --- | --- | --- | --- |
| `state` | `{ activeThreadId?, activeFrameIndex? }` | `{ sessionId, activeThreadId, activeFrameIndex }` | 读取/更新活动线程与帧 |
| `seq` | - | `{ sessionId, seq }` | 读当前事件水位，不消费 |
| `events` | `{ since? }` | `BufferedEvent[]`（含 `seq`/`event`） | 按序号拉取缓冲事件 |
| `waitForEvent` | `{ timeoutMs? }` | event 或 null | 按连接游标消费下一条事件；`timeoutMs<=0` 仅查缓冲 |
| `await` | `{ timeoutMs?=30000, mode?, afterSeq? }` | stop 事件或 null | 等待 stop 事件；见下 |
| `awaitCancel` | - | `{ cancelled }` | 取消该会话进行中的 await |
| `logpointContinue` | `{ threadId? }` | `{ continued }` | 日志点自动 continue（服务端去重） |
| `output` | - | `{ lines, supported, protocol, dropped }` | 增量拉取目标进程输出；不支持时 `supported:false`（不静默） |
| `invoke` | `{ method, args? }` | 方法返回值 | 调用会话客户端白名单方法，见下 |

`await.mode` 语义：`since`（默认，从服务端/显式 afterSeq 水位起）、`new`（只等本次请求之后的新事件）、`all`（按序消费所有未消费 stop）。`afterSeq` 显式给定时优先于水位推进。**客户端实现注意**：await 请求超时必须大于服务端等待时长，参考实现取 `max(timeoutMs + 5000, 10000)`，否则会以客户端超时误报。**客户端水位规则**：客户端只在 `await` 响应上按其 `seq` 推进每会话水位；`invoke`/`events`/`state` 等普通响应即使携带 `seq` 也不得推进，否则会把水位推到当前最新并跳过未消费的 stop 事件。

### invoke 白名单

`invoke` 的 `method` 仅接受以下值（其余一律 `method_not_allowed`）。带 ★ 的方法要求会话具备对应扩展特性，不具备时 `unsupported_operation`：

`threads, stack, threadState, suspend, resume, stepInto, stepOver, stepOut, setBreakpoint, removeBreakpoint, clearBreakpoints, breakpoints, locals, fields, setField, version, capabilities, protocolName, supportedLanguages, isConnected, eval★, enableBreakpoint, disableBreakpoint, getBreakpointInfo★, expandVariable★, getTargetMetadata★, getTypeInfo★, getSymbol★, getThreadBatchInfo★, resolvePerfTargetHint, supportsPerf`

`enableBreakpoint`/`disableBreakpoint`/`resume` 由 daemon 侧托管处理（模拟断点持久化、paused 状态记账），其余方法透传会话客户端。

### perf 扩展命令

`perfRun` / `perfResolveTarget` / `perfArtifact` / `perfWatchStart` / `perfWatchPoll` / `perfWatchStop` 由 perf 域经 IPC 扩展注册（`src/ipc/commands.ts` + `src/perf/daemon.ts`）。参数与返回结构较丰富，第三方客户端可先只做透明透传（`params` 原样发送、`result` 原样返回），细节参见 `src/daemon/daemonRunner.ts` 与 docs/perf。

## 7. 错误码

daemon 层错误码（`IpcCommandError` / `DaemonCommands` 分派产生）：

| code | 含义 |
| --- | --- |
| `protocol_mismatch` | 协议版本不匹配 |
| `unauthorized` | token 校验失败 |
| `no_session` | 无活动会话 |
| `session_not_found` | 会话不存在 |
| `invalid_params` | 缺少必需参数（如 debug 无 config） |
| `method_not_allowed` | invoke 方法不在白名单 |
| `unsupported_operation` | 会话不支持该操作 |
| `unknown_command` | 命令未注册 |
| `shutting_down` | daemon 正在停止，拒绝新会话 |
| `launch_failed` 及 `LaunchError.code` | 目标启动失败 |
| `session_failed` | 会话创建失败 |
| `response_too_large` | 响应编码超限（降级错误） |
| `internal_error` | 未分类内部错误 |
| 客户端侧 | `timeout`、`connection_closed`（TS 客户端本地产生） |

## 8. 第三方客户端实现清单

最小可用实现必须满足：

1. 帧编解码（§3）与流式半帧处理；
2. `hello` 握手（§4），含 token 文件读取与 `protocol_mismatch`/`unauthorized` 处理；
3. 请求/响应按 `id` 匹配，带每请求超时；
4. `seq`/`error.code`/APIError 扩展字段的透传或映射；
5. 值标签还原（§5）；
6. 若实现 `await`：遵守客户端超时大于服务端等待的规则（§6）；
7. 建议：连接关闭时快速失败所有在途请求（参考实现行为），上下文管理器/析构时静默关闭。

## 9. 兼容性策略

- `PROTOCOL_VERSION = 1` 冻结；字段只增不改语义；新增命令以 `unknown_command` 探测，客户端应将未知命令视为能力缺失而非致命错误；
- 会话绑定、水位推进等有状态语义以本文档为准；服务端行为变更须同步本文档并 bump 版本。
