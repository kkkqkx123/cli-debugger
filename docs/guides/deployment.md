# 部署与运维指南

面向部署环境的安装、配置与 daemon 运维说明。SDK 执行机制（无头进程内 / daemon 两条路径）的历史原理分析见
`docs/plan/archive/sdk-release-and-docs-remediation-plan.md`。

## 环境要求

- Node.js **22+**（ESM-only 包；npm `engines` 默认仅警告不拦截，部署前请确认运行时版本）
- 各协议运行时按需安装：JDK（JDWP/JFR/jcmd）、Delve（DLV）、LLDB + Python、debugpy、Node.js inspector

## 安装

```bash
# 全局安装（获得 dap 命令）
npm install -g cli-debugger

# 局部安装（SDK 集成）
npm install cli-debugger

# 免安装执行 CLI（仅开发联调，不用于受监管的常驻进程）
npx -p cli-debugger dap --help
```

包内容：`dist/` 编译产物（不含测试代码）、`examples/` 可运行示例（通过包自引用导入）、`skills/debug-service/` 用户向调试 skill、README。

## 集成商调用约定

外部集成通过命令名 `dap` 解析可执行体，不在调用点拼接解释器加脚本路径。全局安装与项目安装均落在 PATH 解析；免安装的 npx 形态只用于开发联调，不用于受监管的常驻进程（临时缓存路径不稳定、首次使用需要网络、版本浮动）。版本探针执行 `dap version --json`，返回包版本、daemon 协议版本与运行时信息；不要用运行时版本代替包版本做版本判断。

## CLI 使用

```bash
# 无状态直连模式：每条命令独立运行，退出时关闭自建会话
dap --host 192.168.1.100 --port 5005 threads

# 远端附加支持 IPv6 中括号写法，缺省端口按协议回填
dap debug jdwp --attach 192.168.1.100:5005
dap debug jdwp --attach '[::1]:5005'

# 远端路径映射（远端=本地，可重复），远端源码在本地展示时换算后再读文件
dap --source-map /remote/app=/local/app debug dlv --attach 192.168.1.100:2345

# daemon 持久会话模式：会话与事件缓冲托管在常驻进程
dap daemon start                      # 启动 daemon
dap --daemon debug --program ./app &
dap --daemon break add main.go:10
dap --daemon await -t 30000
dap daemon status
dap daemon stop
```

## 远程调试

远端连接均为明文传输，仅可在可信网络使用。非回环地址会输出明文提示。

* 在目标机运行：在目标机执行 `dap daemon start` 后在该机执行调试命令，会话直连本机目标端口。
* 端口转发后连回环：在本地执行 `ssh -L 5005:localhost:5005 user@remote`，再用 `dap debug jdwp --attach 127.0.0.1:5005` 连接。
* 本机 daemon 不做跨机网关，不可将本地 socket 暴露给远端复用。

拉起与附加对照：本地拉起要求回环地址，远端目标一律使用附加。含本地程序且目标为非回环地址时，若无自定义拉起命令则直接失败，应改用附加或先做端口转发。进程号附加仅本地 lldb 可用。

路径映射双向语义：远端到本地用于源码展示与本地文件读取，本地到远端用于断点下发。给定远端到本地映射后，本地路径的断点位置会自动换算为远端路径；无映射时行为不变；类名与异常过滤器等非文件位置不受影响。映射前后缀重叠时的行为不予保证，前后缀应保持不重叠。

直连适配器协议（dotnet、ruby、php）默认不托管拉起，需先手起适配器再用无拉起附加，或提供自定义拉起命令与 `--launch-config` 对象 JSON 透传。

## SDK 集成

```typescript
import { Debugger, resolveDebugConfig } from "cli-debugger";

// 显式配置（Debugger 入口不自动读取文件/环境变量）
const dbg = await Debugger.connect({ protocol: "jdwp", port: 5005 });

// 从 TOML 文件 + DEBUGGER_* 环境变量解析连接配置
const dbg2 = await Debugger.connect(await resolveDebugConfig());

// 无头闭环（CI / AI Agent）
const d3 = await Debugger.launch({ program: "app.py" });
const stop = await d3.waitForStop({ timeout: 30_000 });
await d3.terminate();
```

注意：本包为 ESM-only，CommonJS 项目需用动态 `import()`。

## Daemon 运维

### 进程与 socket

| 项 | 默认值 | 说明 |
| --- | --- | --- |
| socket 路径 | `$XDG_RUNTIME_DIR/cli-debugger-daemon.sock`；无 XDG 时 `$TMPDIR/cli-debugger-<uid>/` | 可用 `dap daemon start --socket` 或 CLI `--socket` 覆盖；`--project <name>` 使用项目级隔离 socket |
| token | 启动时生成 32 字节随机值，写入 socket 旁 0600 token 文件 | 客户端握手自动校验；`--no-auth` 关闭（仅测试环境） |
| 日志 | `$XDG_STATE_HOME/cli-debugger/daemon.log`（目录 0700 / 文件 0600） | 无 `$XDG_STATE_HOME` 时回落至 `~/.local/state` |
| 空闲退出 | `--idle-timeout <ms>`，0 为常驻 | 无请求且无活跃会话时自动退出 |
| 自动拉起 | `--auto-start`（CLI）或 `CLI_DEBUGGER_AUTO_START=1` | 连接失败时 spawn detached daemon，最多 25×200ms 健康检查；`protocol_mismatch` 不重试 |

### 权限

- socket 文件 0600，所在目录 0700；daemon 启动前校验目标必须是 socket 文件，不会删除普通文件
- 远程调用采用方法白名单（`daemon/protocol.ts` 的 `INVOKE_METHODS`），未列入白名单的方法被拒绝

### systemd 用户级服务示例

```ini
# ~/.config/systemd/user/cli-debugger-daemon.service
[Unit]
Description=cli-debugger persistent daemon

[Service]
ExecStart=%h/.npm-global/bin/dap daemon start --idle-timeout 0
Restart=on-failure

[Install]
WantedBy=default.target
```

容器环境注意：单容器单 daemon；若容器内无 `$XDG_RUNTIME_DIR`，socket 落在 `$TMPDIR/cli-debugger-<uid>/`，挂载 volume 时需一并持久化该目录与 token 文件。

## 环境变量清单

### 通用

| 变量 | 说明 |
| --- | --- |
| `DEBUGGER_PROTOCOL` / `DEBUGGER_HOST` / `DEBUGGER_PORT` / `DEBUGGER_TIMEOUT` | 连接参数（经 `resolveDebugConfig()` 或 perf CLI 生效） |
| `DEBUGGER_OUTPUT` / `DEBUGGER_COLOR` / `DEBUGGER_VERBOSE` | 输出行为 |
| `DEBUGGER_WATCH` / `DEBUGGER_INTERVAL` | watch 行为 |
| `CLI_DEBUGGER_AUTO_START` | 置 `1` 时 CLI 连接失败自动拉起 daemon |

### 路径类

| 变量 | 说明 |
| --- | --- |
| `DEBUGGER_CONFIG_PATH` | 覆盖全局配置目录（默认 `~/.config/debugger`） |
| `DEBUGGER_CACHE_PATH` | 覆盖缓存目录（默认 `~/.cache/debugger`） |
| `DEBUGGER_LOG_PATH` | 覆盖日志目录 |

### perf 专用

`DEBUGGER_PERF_JDK_HOME` / `DEBUGGER_PERF_GO_PPROF_ENDPOINT` / `DEBUGGER_PERF_JMX_ENDPOINT` / `DEBUGGER_PERF_DOTNET_MONITOR` / `DEBUGGER_PERF_RUBY_SAMPLER` / `DEBUGGER_PERF_OUTPUT_DIR` / `DEBUGGER_PERF_STORAGE_DIR` / `DEBUGGER_PERF_DEBUGINFOD_URL` / `DEBUGGER_PERF_TIMEOUT` / `DEBUGGER_PERF_SAMPLE_INTERVAL` / `DEBUGGER_PERF_NODE_INSPECTOR_PORT` / `DEBUGGER_PERF_MAX_OUTPUT_BYTES` / `DEBUGGER_PERF_ALLOW_DESTRUCTIVE` / `DEBUGGER_PERF_KEEP_ARTIFACTS` / `DEBUGGER_PERF_REDACT` / `DEBUGGER_PERF_USE_DAEMON` / `DEBUGGER_PERF_JMX_USER` / `DEBUGGER_PERF_JMX_PASSWORD`（JMX 口令仅接受环境变量与命令行，永不写入配置文件/日志/报告）

## 退出码

退出码按 `ErrorType` 映射（见 `src/cli/formatter.ts`），脚本可据此分支：

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 输入错误（input）/ 常规失败 |
| 2 | 连接或目标不可达（connection，含 daemon 连接失败） |
| 3 | 协议错误（protocol）/ 等待停止事件超时 |
| 4 | 命令错误（command，如未知会话、不支持操作） |
| 5 | 内部错误（internal） |

## 常见问题

- **`protocol_mismatch`**：daemon 由旧版本启动，先 `dap daemon stop` 后重启。
- **`Cannot connect to debug daemon`**：daemon 未启动或 socket 路径不符；用 `dap daemon start` 或加 `--auto-start`。
- **SDK 设置 `DEBUGGER_HOST` 无效**：设计如此——`Debugger` 入口只吃显式配置，需经 `resolveDebugConfig()` 桥接（见上文）。
- **高风险 perf 命令被拒**：`dump`、`histo --live` 需同时满足 `allowDestructive`（配置）与 `--yes`（命令行）。
