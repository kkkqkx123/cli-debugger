# CLI 命令指南

## 概述

CLI 使用 **Commander** 库实现，入口在 `src/cli/index.ts`。二进制名称为 `dap`。

入口只负责装配 commander program、注册 daemon `preAction` 和挂载命令组。命令实现位于 `src/cli/commands/`：

| 文件 | 命令 |
|------|------|
| `session.ts` | `debug` / `stop` / `restart` / `sessions` |
| `execution.ts` | `step` / `continue` / `pause` |
| `breakpoints.ts` | `break` 及子命令 |
| `inspection.ts` | `frame` / `context` / `eval` / `inspect` / `threads` / `thread` |
| `daemon.ts` | `daemon` / `await` / `output` |
| `perf/index.ts` + `perf-*.ts` | `perf` 命令组（shared / discovery / run / diagnosis / history） |

命令之间共享的状态集中在 `src/cli/context.ts` 的 `CliContext`（session manager、输出模式、daemon 连接、上下文行数）以及 `requireClient` / `loadSessionState` / `saveSessionState` / `resolveThreadId` / `buildAutoContext` / `emitAutoContext` 等辅助方法。新增命令时通过参数接收 `Command`，使用 `context` 单例，不要新增模块级可变全局变量。

## 全局选项

核心全局选项：

```
--json              JSON 输出格式
--context-lines N   源代码上下文行数（默认 5）
--session <id>      使用指定会话 ID
--daemon            route 到常驻 daemon
--socket <path>     daemon socket 路径
--project <name>    项目级 daemon socket
--auto-start        无法连接时自动启动 daemon
--source-map R=L    远端到本地路径映射（可重复）
```

视图/裁切选项（对 `context` 与自动上下文生效，定义在顶层一次，子命令不再重复定义）：

```
--quiet --fields --stack-limit --locals-limit --threads-limit
--source-limit --output-limit --max-value-length --max-array-preview
--filter --limit --no-color --no-redact
```

这些选项可以放在子命令前或后，统一由顶层 `preAction` 读取。

## 命令列表

### `dap debug` — 启动调试会话

```
dap debug [protocol] [args...]
  -H, --host <host>         调试适配器主机（默认 127.0.0.1）
  -p, --port <port>         调试适配器端口（默认 5005）
  -t, --timeout <ms>        连接超时（默认 30000）
  -e, --break-on-exception  设置异常断点
  --program <path>          程序/二进制路径（自动检测协议）
  --attach <host:port>      远程附加到适配器
  --pid <pid>               附加到进程 PID
```

协议自动检测规则（基于 --program 扩展名）：

| 扩展名 | 协议 |
|--------|------|
| `.go` | dlv |
| `.java`, `.class`, `.jar` | jdwp |
| `.py` | debugpy |
| `.js`, `.ts`, `.mjs`, `.cjs` | js-debug |
| 无扩展名, `.out`, `.bin`, `.exe` | lldb |

### `dap stop` — 停止会话

```
dap stop [session-id]
```

### `dap restart` — 重启会话（保留断点）

```
dap restart [session-id]
```

### `dap sessions` — 列出所有会话

```
dap sessions
```

### `dap step` — 单步执行

```
dap step [direction] [thread-id]
  direction: in, out, over（默认 over）
```

### `dap continue` — 继续执行

```
dap continue [thread-id]
  --to <location>     运行到指定位置（file:line[:condition]，支持 Windows 盘符路径）
  --timeout <ms>      运行到指定位置的等待超时（默认 30000）
```

### `dap pause` — 暂停执行

```
dap pause [thread-id]
```

### `dap break` — 断点管理

```
dap break list|ls           列出断点（--limit/--filter 由全局选项提供）
dap break add <location>    添加断点（file:line[:condition]，支持 C:\path\a.java:12）
  --type <type>             类型: line, exception, method-entry, method-exit,
                            field-access, field-modify, class-load, class-unload,
                            thread-start, thread-death；非法值直接报错
  --condition <expr>        覆盖 location 中的内联条件
  --hit-count <n>           第 n 次命中时停止
dap break remove|rm <id>    删除断点
dap break clear             清除所有断点
```

### `dap context` — 显示调试上下文

```
dap context [thread-id]
  -l, --lines <number>  上下文行数
```

`--fields`、`--stack-limit`、`--locals-limit`、`--filter`、`--quiet` 等视图选项是全局选项，放在 `context` 前后均可。

### `dap await` — 等待停止事件

```
dap await [-t <ms>] [--all]
  -t, --timeout <ms>  最长等待时间（默认 30000；超时退出码 124）
  --all               消费历史停止事件
```

### `dap eval` — 求值表达式

```
dap eval <expression> [thread-id]
  --frame <index>  栈帧索引（默认 0）
```

### `dap inspect` — 检查变量

```
dap inspect <variable> [thread-id]
  --depth <number>   检查深度（默认 1）
  --frame <index>    栈帧索引（默认 0）
```

### `dap threads` — 列出线程

```
dap threads
```

### `dap thread` — 切换线程

```
dap thread <id>
```

### `dap output` — 刷新缓冲输出

```
dap output
  -t, --timeout <ms>  等待超时（默认 500）
  -f, --follow        持续跟踪输出（Ctrl+C 停止）
```

## Auto-Context 模式

每次执行变异命令（debug, step, continue, pause, break add, break remove 等）后，CLI 自动输出当前上下文：

- 当前线程信息
- 当前位置（文件:行号）
- 源代码上下文（当前行前后若干行）
- 局部变量
- 调用栈
- 活动线程列表
- 断点列表

## 输出格式化

两种输出模式：

- `text`（默认）：表格和文本格式
- `json`（`--json` 标志）：JSON 格式，适合程序化处理

## 实现要点

- `SessionManager` 是全局单例，管理多会话
- `requireClient()` 检查当前会话是否存在
- `resolveThreadId()` 自动解析线程 ID（优先使用活跃线程）
- `detectProtocol()` 根据文件扩展名自动检测协议
- `readSourceContext()` 读取源代码文件显示上下文
- `buildAutoContext()` 收集当前调试状态