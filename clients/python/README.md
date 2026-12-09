# cli-debugger-daemon-client

cli-debugger daemon IPC 的官方 Python 客户端。**纯标准库实现（零第三方依赖）**，无需安装本项目的 npm 包即可通过常驻 daemon 使用完整的调试会话能力——等价于"通过服务消费动态库"，而非直接链接。

协议规范见仓库根目录 [docs/guides/daemon-ipc-protocol.md](../../docs/guides/daemon-ipc-protocol.md)（端点解析、帧格式、握手、命令参考、错误模型）。

## 安装

```bash
# 从仓库源码安装
pip install clients/python

# 或开发模式
pip install -e clients/python
```

要求 Python >= 3.10，POSIX 平台（Windows 命名管道暂不支持，显式抛 `NotImplementedError`）。

## 前置条件

启动 daemon（需要本仓库构建产物，Node.js 22+）：

```bash
npm install && npm run build
dap daemon start            # 或让 CLI/SDK 的 auto-start 机制代劳
```

默认端点：`$XDG_RUNTIME_DIR/cli-debugger-daemon.sock`（无 XDG 时为 `$TMPDIR/cli-debugger-<uid>/`）。可用环境变量 `CLI_DEBUGGER_SOCK`（显式路径）或 `CLI_DEBUGGER_PROJECT`（项目隔离名）覆盖，也可在 `connect()` 中显式传入。

## 快速开始

```python
from cli_debugger_daemon import DaemonClient

with DaemonClient.connect() as client:
    print(client.ping())                       # 存活探测
    print(client.status())                     # 全量状态快照
    print(client.sessions())                   # 会话列表

    # 在 daemon 中创建会话（目标由 daemon 托管）
    result = client.debug({
        "protocol": "jdwp",
        "host": "127.0.0.1",
        "port": 5005,
        "timeout": 30000,
    })
    session_id = result["sessionId"]

    # 白名单方法调用（透传到会话客户端）
    threads = client.invoke("threads", session_id=session_id)
    client.invoke("suspend", args=[threads[0]["id"]], session_id=session_id)
    stack = client.invoke("stack", args=[threads[0]["id"]], session_id=session_id)

    # 等待 stop 事件（客户端超时自动大于服务端等待，见协议规范 §6）
    stop = client.await_stop(timeout_ms=30000, session_id=session_id)

    # 增量读取目标进程输出
    print(client.output(session_id=session_id))

    client.stop(session_id=session_id)
```

低层用法（任意命令透传）：

```python
client.request("perfRun", params={"capability": "cpu.profile", "pid": 3421})
```

## 错误模型

| 异常 | 触发 |
| --- | --- |
| `DaemonError` | daemon 返回 `ok:false`（`code` + `message`），或本地超时/连接关闭 |
| `DaemonAPIError(DaemonError)` | 错误源自协议层 `APIError`（附加 `error_type`/`error_code`/`context`） |
| `FrameError` | 帧超限（32 MB）、载荷非法或不可序列化为 JSON |
| `FileNotFoundError` | 端点不存在（daemon 未启动） |

本地产生的错误码：`timeout`（请求超时）、`connection_closed`、`protocol_mismatch`（握手阶段）。

## 值语义说明

- daemon 返回的 `__date` 标签还原为 `datetime`；`__bigint` 还原为 `int`；
- `__undefined` / `__cycle` 还原为 `None`（Python 无对应语义，见协议规范 §5）；
- 请求侧 `datetime` 自动编码为 `__date` 标签；循环引用编码为 `__cycle` 标签，`NaN`/`Infinity` 编码为 `null`（与 TS `JSON.stringify` 一致，避免 daemon 端 `JSON.parse` 失败）。

## 客户端行为约定

- 单连接内请求按 id 匹配、线程安全；reader 线程在后台分发响应；
- **仅 `await` 响应推进每会话水位**（`seq`），`await_stop(mode="since")` 复用该水位，与 TS 客户端语义一致；`invoke`/`events` 等普通响应即使携带 `seq` 也不推进，避免跳过未消费的 stop 事件；
- 连接关闭（主动 `close()` 或 reader 检测到对端断开）都会立即以 `connection_closed` 失败所有在途请求，并将 `is_closed` 置为 `True`；
- 可用 `on_close(handler)` 注册一次性关闭回调（已关闭时注册会立即触发）；
- `shutdown()` 在停止 daemon 后自动关闭连接；
- 握手超时 5s、默认请求超时 30s、`await_stop` 客户端超时取 `max(timeout_ms + 5000, 10000)`。

## 运行测试

```bash
# 单元测试（纯 stdlib unittest，无外部依赖）
python -m unittest discover -s clients/python/tests -v

# 端到端测试（需要先 npm run build；无构建产物时自动跳过）
python -m unittest clients.python.tests.test_e2e_daemon -v
```

## 范围

- 仅 POSIX Unix domain socket；
- perf 扩展命令（`perfRun` 等）透明透传，结构细节见 `src/perf/daemon.ts`；
- Go/其他语言客户端可依协议规范自行实现，本文档与 TypeScript 参考（`src/daemon/client.ts`）为唯一依据。
