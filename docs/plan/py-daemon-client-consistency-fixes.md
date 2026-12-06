# Python daemon IPC 客户端与 TypeScript 参考实现一致性修复计划

> 分析基线：main 分支（2026-12，提交 `4cc4db1`）。
> 范围：`clients/python/`（Python 薄客户端）与 `src/daemon/client.ts`、`src/daemon/protocol.ts`、`src/ipc/transport.ts`（TypeScript 参考实现）的行为对齐。
> 本文档记录问题清单、修改方案、验收标准与落地状态。

## 一、背景与对照关系

Python 客户端是本项目跨语言集成面的官方薄客户端：不重写调试内核，通过 daemon IPC 复用事件缓冲、会话托管与 await 语义。其直接对照物是 TypeScript 的 `DaemonClient`（`src/daemon/client.ts`）及配套的 `transport`/`protocol`，**不是**高层的 `Debugger` SDK（`src/sdk/`）。因此本计划区分两类差异：

- **同层行为差异**：Python 必须与 TS `DaemonClient` 严格一致，否则会造成跨语言语义漂移，需修复；
- **层次定位差异**：Python 不复制 SDK 的 query/assert/format/perf/group/launch 等能力，属于既定取舍，本计划不做。

总体设计结论：daemon IPC 作为"服务化动态库"、协议固化为对外契约、Python 零依赖薄客户端的架构方向合理。问题集中在**实现与参考实现的语义漂移**与**契约常量双源缺乏同步保障**，而非架构本身。

## 二、问题与修复任务

### T1（P0）事件水位只能由 await 响应推进

**问题**：Python `DaemonClient._dispatch` 对任意带 `sessionId` 的响应都推进 `_last_seq`；`_Pending.is_await` 字段已定义但从未消费。TypeScript 参考实现只对 await 响应推进水位，并有专门测试（`src/daemon/__tests__/client.test.ts:120` "should track per-session watermarks only from await responses"）。

**影响**：调用 `invoke("threads")`、`events` 等非 await 命令会把水位推到当前最新；随后 `await_stop(mode="since")` 带上被污染的水位，可能跳过尚未消费的 stop 事件，并绕过服务端 `awaitCursor` 语义。

**方案**：`_dispatch` 增加 `pending.is_await` 条件；README 与协议规范同步更正"所有响应推进水位"的错误描述。

**修改文件**：`clients/python/src/cli_debugger_daemon/client.py`、`clients/python/README.md`、`docs/daemon-ipc-protocol.md`。

### T2（P0）连接关闭后的状态与快速失败

**问题**：`_reader_loop` 在 EOF/解码失败退出时只失败在途请求，不置 `_closed=True`；`_closed` 仅在用户调用 `close()` 时设置。TypeScript 在 `onClose` 中置 `closed=true` 并快速失败在途请求。

**影响**：daemon 主动关闭或崩溃后，`is_closed` 仍为 False；后续请求不会立即失败，而是在 `sendall` 后等待完整请求超时，违背协议规范 §8 第 7 条。

**方案**：reader 线程退出（`finally`）时置 `_closed=True`、失败在途请求并触发关闭通知；`close()` 允许重复调用且始终尽力释放 socket（避免 reader 先关闭导致 fd 泄漏），并避免对当前线程 `join`。

**修改文件**：`clients/python/src/cli_debugger_daemon/client.py`。

### T3（P1）日期标签兼容 Python 3.10

**问题**：`decode_value` 直接用 `datetime.fromisoformat` 解析 `__date`；daemon 端 `Date.toISOString()` 产出带 `Z` 后缀的时间，而 `fromisoformat` 对 `Z` 的支持始于 Python 3.11，`pyproject.toml` 却声明 `requires-python >= 3.10`。

**方案**：解析前将末尾 `Z` 归一化为 `+00:00`；本地测试在 3.12 下通过不再掩盖 3.10 的失败。

**修改文件**：`clients/python/src/cli_debugger_daemon/protocol.py`。

### T4（P1）项目名 slug 与 TypeScript 对齐

**问题**：Python `_project_slug` 用 `str.isalnum()`，保留 Unicode 字母；TypeScript 用 `[^a-z0-9._-]+` 将非 ASCII 替换为 `-`。当 `CLI_DEBUGGER_PROJECT` 含中文时，两端解析出的 socket 路径不同，Python 无法连上 daemon。

**方案**：改用与 TS 等价的正则（`[^a-z0-9._-]+` → `-`，再去首尾 `-`），全部非 ASCII 项目名统一抛 `ValueError` 并回退默认端点，行为与 TS 一致。

**修改文件**：`clients/python/src/cli_debugger_daemon/transport.py`。

### T5（P1）invoke 白名单补充能力元数据

**问题**：Python 硬编码 31 个方法名，丢失 TypeScript `INVOKE_METHODS` 的 `requiresFeature` 元数据，客户端也不做校验；服务端调整白名单时需手工同步两处，存在漂移风险。

**方案**：改为"方法规格表 + 派生的方法名元组 + 能力需求映射"结构，保留现有 `INVOKE_METHODS` 导出兼容性，新增 `INVOKE_METHOD_SPECS` 与 `INVOKE_FEATURE_REQUIREMENTS`。校验仍由服务端唯一负责，客户端只提供元数据。

**修改文件**：`clients/python/src/cli_debugger_daemon/protocol.py`、`clients/python/src/cli_debugger_daemon/__init__.py`、`clients/python/tests/test_client.py`。

### T6（P2）APIError 判定收紧

**问题**：`error_from_response` 只要 `errorType`/`errorCode`/`context` 任一存在就归类为 `DaemonAPIError`；TypeScript 要求 `errorType` 属合法枚举、`errorCode` 为 number、`message` 为 string。

**方案**：按 TS 规则校验，不完整 payload 回落为普通 `DaemonError`；新增错误类型枚举常量。

**修改文件**：`clients/python/src/cli_debugger_daemon/errors.py`、`clients/python/tests/test_client.py`。

### T7（P2）循环引用与 NaN 编码

**问题**：`encode_value` 对自引用 dict/list 无限递归，抛 `RecursionError`；TypeScript 用 `WeakSet` 输出 `{"__cycle": true}`。Python `json.dumps` 默认输出非标准 `NaN`/`Infinity`，daemon 端 `JSON.parse` 会解析失败并断开连接；TypeScript `JSON.stringify` 输出 `null`。

**方案**：`encode_value` 增加 seen 集合，循环引用输出 `{"__cycle": true}`；`float('nan')`/`inf` 编码为 `null`；`frame_encode` 传 `allow_nan=False` 并在遇到不可序列化值时把 `TypeError`/`ValueError` 统一包装为 `FrameError` 作为兜底。

**修改文件**：`clients/python/src/cli_debugger_daemon/protocol.py`、`clients/python/src/cli_debugger_daemon/transport.py`、`clients/python/tests/test_client.py`、`clients/python/tests/test_transport.py`。

### T8（P2）shutdown 后关闭连接

**问题**：Python `shutdown()` 只发送请求，不关闭连接；TypeScript `shutdown()` 在 `finally` 中 `close()`。

**方案**：`shutdown()` 在 `finally` 中 `close()`，保持返回结果不变。

**修改文件**：`clients/python/src/cli_debugger_daemon/client.py`、`clients/python/tests/test_client.py`。

### T9（P2）关闭通知回调

**问题**：TypeScript 提供 `onClose(cb)`，Python 无对应能力，调用方只能轮询 `is_closed`。

**方案**：新增 `on_close(handler)`；连接关闭（用户主动或 reader 检测到断连）时触发一次，回调异常被吞掉；注册时若已关闭则立即调用。

**修改文件**：`clients/python/src/cli_debugger_daemon/client.py`、`clients/python/README.md`、`clients/python/tests/test_client.py`。

## 三、明确不做的项

| 项 | 原因 |
| --- | --- |
| Windows 命名管道支持 | 既定范围：Python 客户端仅支持 POSIX，显式抛 `NotImplementedError` |
| sendall 写超时 | 与 reader 共用 socket 超时会破坏阻塞读；改用 `select` 写就绪会增加复杂度，当前记录为已知限制 |
| Python SDK 级 facade（query/assert/format/perf/group/launch） | 薄客户端定位，本计划只保证 IPC 层语义一致 |
| asyncio 变体与 AbortSignal 等价取消 | 同步 + 后台线程模型下，取消通过 `await_cancel` 显式完成；异步重写需独立设计 |
| 从 TS 自动生成协议常量 | 本次先补能力元数据；代码生成/契约测试作为后续工作 |

## 四、验收标准

1. `python -m unittest discover -s clients/python/tests -v` 全量通过（e2e 无构建产物时跳过）。
2. 新增覆盖：非 await 响应不推进水位、reader EOF 后快速失败、`on_close` 只触发一次、循环引用/NaN 编码、错误判定收紧、`shutdown` 关闭连接、非 ASCII 项目名与 TS 一致。
3. `npm run typecheck`、`npm run lint` 通过（确认未影响 TypeScript）。
4. 可构建时 `python -m unittest clients.python.tests.test_e2e_daemon -v` 通过。

## 五、落地状态

| 任务 | 状态 | 涉及文件 |
| --- | --- | --- |
| T1 水位仅 await 推进 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/client.py`、`clients/python/README.md`、`docs/daemon-ipc-protocol.md` |
| T2 断连状态与快速失败 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/client.py` |
| T3 日期 Z 兼容 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/protocol.py` |
| T4 项目名 slug 对齐 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/transport.py` |
| T5 invoke 能力元数据 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/protocol.py`、`clients/python/src/cli_debugger_daemon/__init__.py` |
| T6 APIError 判定收紧 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/errors.py` |
| T7 循环引用与 NaN 编码 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/protocol.py`、`clients/python/src/cli_debugger_daemon/transport.py` |
| T8 shutdown 关闭连接 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/client.py` |
| T9 关闭通知回调 | ✅ 已落地 | `clients/python/src/cli_debugger_daemon/client.py` |