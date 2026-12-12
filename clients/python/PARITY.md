# Python 客户端与 TS SDK 对齐矩阵

状态：parity 第一步（2026-12-12）；**P2-8a 已交付同步 `Debugger` 门面**（`clients/python/src/cli_debugger_daemon/facade.py`）。Python 侧现在有两个入口：daemon IPC 薄客户端 `DaemonClient` 与高层门面 `Debugger`。本矩阵登记方法映射与能力缺口；`clients/python/tests/test_parity.py` 守护矩阵中声明的入口，`tests/test_facade.py` 守护门面行为。

## 一、方法映射（`Debugger` 门面，P2-8a）

| Python `Debugger` | TS `Debugger` | 说明 |
| --- | --- | --- |
| `connect` / `close` | `Debugger.connect()` / `disconnect()` | `connect_timeout_ms`（毫秒，优先）与已废弃秒制参数并存 |
| `launch(config)` | `Debugger.launch()` | 自动采纳返回的 `sessionId` |
| `attach(session_id)` | `Debugger.attachDaemonSession()` | 自动采纳会话 |
| `use_session(id)` / `sessions()` / `stop()` | `switchSession()` / `sessions()` / `stop()` | 会话管理 |
| `breakpoint(location, condition?, bp_type?, hit_count?)` | `breakpoint()` | 参数与 TS `setBreakpoint` 对齐（Phase 1） |
| `remove_breakpoint` / `breakpoints` | `removeBreakpoint()` / `breakpoints()` | 断点管理 |
| `pause` / `resume` | `pause()` / `continue()` | 执行控制（`continue` 是 Python 关键字，故用 `resume`） |
| `threads` / `stack` / `locals` / `state` / `output` | `threads()` / `stack()` / `locals()` / `getState()` / `output()` | 基础检查 |
| `wait_for_stop(timeout_ms, after_seq?, mode?)` | `waitForStop()` | await 语义（水位线续等） |
| `evaluate(expression, thread_id?, frame_index?)` | `evaluate()` | 经 `invoke("eval", ...)` 逃生舱 |
| `events(since)` / `version()` / `capabilities()` | `replayEvents()` / `version()` / `getCapabilities()`（deprecated→`protocolCapabilities()`） | 元数据与事件读取 |
| `terminate()` | `terminate()` | 停止会话 + 关闭连接 |

## 二、方法映射（`DaemonClient` 薄客户端）

| Python 方法 | TS 侧等价入口 | 说明 |
| --- | --- | --- |
| `ping` / `status` / `shutdown` | `DaemonClient.ping()` / `status()` / `shutdown()` | daemon 控制面 |
| `debug` / `attach` / `stop` / `state` | 门面同名方法的底层 | daemon 命令面 |
| `latest_seq` / `events` / `wait_for_event` / `await_stop` / `await_cancel` | `DaemonClient.latestSeq()` / `events()` / `await()` | 事件缓冲与 await |
| `logpoint_continue` | `Debugger.addLogpoint()`（命中路径） | 日志点 render-then-continue |
| `invoke` | daemon `invoke`（逃生舱） | 任意协议方法透传 |
| `last_seq` / `is_closed`（属性） / `on_close` | `DaemonClient`（TS）同名语义 | 传输层辅助 |

## 三、能力缺口（后续项）

- 门面无事件订阅 API（无回调式 `on("breakpoint", ...)`）：需轮询 `events()` / `wait_for_stop()`（P2-8b）。
- 无 assert / watch / format / group 等价物（P2-8b）。
- 无数据断点、断点导入导出、断点命中统计。
- 门面无异步（asyncio）包装：传输层为线程 + socket 模型，保持同步 API。

## 四、维护约定

1. 重命名或删除上表 Python 方法时，必须同步更新本矩阵与 `test_parity.py` / `test_facade.py`。
2. TS 侧新增对齐方法（如 `stepBack`）时按需登记到矩阵或缺口清单。
3. parity 门面分阶段方案见 `docs/plan/phase2-api-convergence-design.md` Track P。
