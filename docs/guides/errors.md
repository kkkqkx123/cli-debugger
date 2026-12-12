# 错误处理指南

面向 SDK 与 CLI 使用者的错误处理手册。开发约定见 `AGENTS.md`；部署侧常见问题见 `docs/guides/deployment.md`。

## 错误类总览

四类公开错误互不继承，用 `instanceof` 判别后按各自结构处理：

| 错误类 | 导出位置 | 触发域 | 标识形式 |
| --- | --- | --- | --- |
| `APIError` | `cli-debugger/protocol`（并经根入口 re-export） | 协议层：连接、断点、变量求值等 | `type`（五类）+ 数字 `code` + `context` |
| `DaemonError` | `cli-debugger/daemon` | daemon IPC：连接、握手、命令路由 | 字符串 `code` |
| `PerfError` | `cli-debugger/perf` | 性能分析：工具、目标、JMX | `perf.*` 字符串 `code` + `suggestions[]` |
| `AssertionError` | `cli-debugger`（根入口） | SDK 断言模块（`dbg.assert.*`） | `detail`（expected/actual/name） |

```typescript
import { Debugger } from "cli-debugger";
import { APIError } from "cli-debugger/protocol";
import { DaemonError } from "cli-debugger/daemon";
import { PerfError, AssertionError } from "cli-debugger/perf"; // AssertionError 经根入口导出
```

## APIError（协议层）

```typescript
class APIError extends Error {
  type: ErrorType;    // "connection" | "protocol" | "command" | "input" | "internal"
  code: number;       // 数字错误码，见下表
  context?: Record<string, unknown>;  // 诊断上下文（如 jdwpErrorCode）
  toJSON(): Record<string, unknown>;  // 结构化序列化
}
```

### ErrorType 分五类

| type | 含义 | 典型处理 |
| --- | --- | --- |
| `connection` | 目标不可达 / 连接中断 | 重试或检查目标进程与端口 |
| `protocol` | 协议编解码 / 序列异常 | 通常是实现缺陷，附 `context` 上报 issue |
| `command` | 命令在目标上执行失败（如类未加载） | 检查目标状态后重试 |
| `input` | 调用方参数非法（线程/对象/断点 ID） | 修正参数，无需重试 |
| `internal` | 工具内部错误 | 附完整错误上报 issue |

### 数字 code 段（`ErrorCodes`）

| 段 | code | 名称 | 说明 |
| --- | --- | --- | --- |
| 连接 2xxx | 2001 | ConnectionFailed | 连接失败 |
| | 2002 | ConnectionRefused | 目标拒绝连接（未监听该端口） |
| | 2003 | ConnectionTimeout | 连接超时 |
| | 2004 | HandshakeFailed | 协议握手失败 |
| | 2005 | ConnectionClosed | 连接已关闭（含目标 VM 已退出） |
| 资源 3xxx | 3001 | ResourceNotFound | 资源不存在（类/方法未找到） |
| | 3002 | InvalidInput | 输入非法 |
| | 3003 | UnsupportedCommand | 命令不受支持 |
| | 3004 | InvalidThreadId | 线程 ID 非法 |
| | 3005 | InvalidBreakpointId | 断点 ID 非法 |
| | 3006 | InvalidObjectId | 对象 ID 非法 |
| | 3007 | ThreadNotSuspended | 线程未挂起（需先暂停才能检查） |
| 协议 4xxx | 4001 | ProtocolError | 协议层错误 |
| | 4002 | DecodeError | 解码失败 |
| | 4003 | EncodeError | 编码失败 |
| | 4004 | InvalidPacket | 数据包非法 |
| | 4005 | UnexpectedReply | 应答与请求不匹配 |
| 内部 5xxx | 5001 | InternalError | 内部错误 |
| | 5002 | NotImplemented | 未实现 |
| | 5003 | Timeout | 操作超时 |
| Delve 6xxx | 6001 | NotFound | Delve: 未找到 |
| | 6002 | NotReadable | Delve: 不可读 |
| | 6003 | NotSupported | Delve: 不支持 |

JDWP 原始错误码（VM_DEAD、INVALID_THREAD 等）会被自动映射到上述 code，并保留在 `context.jdwpErrorCode` 中。

## DaemonError（daemon IPC）

```typescript
class DaemonError extends Error {
  code: string;  // 字符串错误码，见下表
}
```

| code | 场景 | 恢复动作 |
| --- | --- | --- |
| `connection_closed` | daemon 进程退出 / socket 断开 | 重启 daemon（`dap daemon start`）后重试；SDK 侧可用 `useDaemon({ autoStart: true })` 自动拉起 |
| `timeout` | 请求超时（默认 30s/请求） | 检查 daemon 负载；增大 `DaemonClient.connect(socket, timeoutMs)` |
| `protocol_mismatch` | 客户端与 daemon 版本不同（PROTOCOL_VERSION 不一致） | `dap daemon stop` 后重启 daemon，勿绕过重试（CLI/SDK 对此码不自动重试） |
| `no_session` | daemon 无活动会话 | 先建立会话（`dap --daemon debug ...` 或 `Debugger.launch({ daemon: true })`） |
| `session_not_found` | 指定的 sessionId 不存在 | `dap --daemon sessions` 查看现存会话 |
| `invalid_params` | 请求参数非法 | 修正参数 |
| `session_failed` | daemon 侧建立会话失败（目标连接失败等） | 查看 daemon 日志（`$XDG_STATE_HOME/cli-debugger/daemon.log`） |
| `method_not_allowed` | `invoke` 的方法不在白名单 | 使用白名单内的方法；需要新方法请提交 issue |
| `unsupported_operation` | 会话能力不支持该操作（能力门控） | 先查询 `dbg.protocolCapabilities()` |
| `unknown_command` | IPC 命令未注册 | 检查 CLI/SDK 与 daemon 版本是否一致 |
| `shutting_down` | daemon 正在关闭 | 等待重启后重试 |

## PerfError（性能分析域）

```typescript
class PerfError extends Error {
  type = "perf";
  code: string;             // perf.* 前缀错误码
  suggestions: string[];    // 恢复建议（英文）
  toJSON(): PerfErrorJSON;  // { type, code, message, suggestions }
}
```

| code | 含义 |
| --- | --- |
| `perf.tool_not_found` | 所需外部工具未安装 / 不在 PATH |
| `perf.permission_denied` | 权限不足（ptrace/系统级工具） |
| `perf.attach_failed` | 附加目标进程失败 |
| `perf.command_timeout` | 工具命令超时 |
| `perf.command_cancelled` | 命令被取消 |
| `perf.command_failed` | 工具命令非零退出 |
| `perf.spawn_failed` | 工具进程启动失败 |
| `perf.invalid_target` | 目标解析失败 / 参数组合非法 |
| `perf.unsupported_platform` | 当前平台不支持该工具 |
| `perf.output_parse_error` | 工具输出解析失败（工具版本差异） |
| `perf.target_not_jvm` | 目标不是 JVM |
| `perf.already_registered` | 重复注册 |
| `perf.invalid_input` | 输入非法 |
| `perf.not_implemented` | 未实现 |
| `perf.jmx_unreachable` | JMX 端点不可达 |
| `perf.jmx_auth_failed` | JMX 认证失败（检查 `DEBUGGER_PERF_JMX_USER/PASSWORD`） |
| `perf.jmx_unsupported` | 该 JMX 路径不支持所请求的操作 |

`allowDestructive` 门控拒绝（`dump`、`histo --live` 缺少 `--yes`）属于输入校验，以输入错误而非 PerfError 形式报告。

## SDK 层错误来源

SDK 门面层的输入与状态校验统一使用结构化错误（原先部分位置抛裸 `Error`，已替换为错误工厂；`message` 保持不变，依赖消息正则的调用方不受影响）：

| 场景 | 错误形态 | 位置 |
| --- | --- | --- |
| 无活动会话 / 无可用线程（`dbg.query.*`） | `APIError`（command, 3001 ResourceNotFound） | `src/sdk/query/index.ts` |
| launch/attach 参数校验失败（缺 program、协议检测失败、远端 host、pid 非法等） | `APIError`（input, 3002 InvalidInput） | `src/sdk/launch.ts` |
| perf watch 信号列表为空或未知名 | `PerfError`（`perf.invalid_input`） | `src/perf/watch.ts` |
| `waitForStop` 无会话 / 协议不支持求值 | `APIError`（command, 3001/3003） | `src/sdk/debugger.ts` |

## AssertionError（SDK 断言）

```typescript
class AssertionError extends Error {
  detail: {
    expected: unknown;  // 断言期望值
    actual: unknown;    // 实际值（无法取回时为 undefined）
    name?: string;      // 变量 / 表达式名
  };
}
```

断言失败不是"错误"而是"验证结果"——在 CI 中通常应捕获后标记用例失败，而不是重试：

```typescript
try {
  await dbg.assert.variable("count", 5);
} catch (err) {
  if (err instanceof AssertionError) {
    console.error(`check failed: ${err.message}`, err.detail);
    process.exitCode = 1;
  } else {
    throw err;  // 非 AssertionError 是真错误，向上传播
  }
}
```

## 统一处理模式

```typescript
import { APIError } from "cli-debugger/protocol";
import { DaemonError } from "cli-debugger/daemon";
import { Debugger, AssertionError } from "cli-debugger";

try {
  const dbg = await Debugger.connect();          // 无参：从文件 + DEBUGGER_* 环境解析
  await dbg.breakpoint("App.java:42");
} catch (err) {
  if (err instanceof APIError) {
    // 按 type/code 分支：connection 类可重试，input 类需修参
    if (err.type === "connection") retryWithBackoff();
    else console.error("input/protocol issue:", err.toJSON());
  } else if (err instanceof DaemonError) {
    // daemon 侧问题：检查 daemon 进程与版本
    console.error(`daemon ${err.code}: ${err.message}`);
  } else {
    throw err;
  }
}
```

序列化：`APIError.toJSON()` / `PerfError` 的 JSON 形态可直接写入结构化日志；`message` 永远为英文，便于日志检索。

## 维护约定

源码中的错误码常量（`ErrorCodes`、`PerfErrorCode`、DaemonError code 字符串）与本手册表格一一对应。新增错误码时请同步更新本文件，review 时按表核对。
