# CLI 命令指南

## 概述

CLI 使用 **Commander** 库实现，入口在 `src/cli/index.ts`。二进制名称为 `dap`。

入口只负责装配 commander program、注册 daemon `preAction` 和挂载命令组。命令实现位于 `src/cli/commands/`：

| 文件 | 命令组 |
|------|------|
| `session.ts` | `session` 组：`debug` / `stop` / `restart` / `sessions` |
| `execution.ts` | `exec` 组：`step` / `continue` / `pause` |
| `breakpoints.ts` | `break` 组及子命令 |
| `inspection.ts` | `inspect` 组：`frame` / `context` / `eval` / `threads` / `thread` / `info`，以及变量检查默认动作 |
| `daemon.ts` | `daemon` 组（`start` / `status` / `stop` / `await`）与顶层 `output` |
| `perf/index.ts` + `perf-*.ts` | `perf` 命令组（shared / discovery / run / diagnosis / history） |

顶层命令收敛为 `session / exec / break / inspect / daemon / output / perf / version`。旧的平铺命令（`debug`、`step`、`threads`、`await` 等）仍作为隐藏的兼容 alias 可用，并在帮助文本中标注 deprecated。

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

视图/裁切选项统一由 `--view <preset>` 收敛（`minimal` / `default` / `full`，或逗号分隔字段列表），默认值可在配置文件 `[view]` 段设置：

```
--view <preset>     自动上下文视图预设或字段列表
--quiet             输出单行摘要
--limit N           列表类命令最大行数
--no-color          禁用 ANSI 颜色
--no-redact         关闭敏感信息脱敏
```

以下旧视图旋钮仍可用但已 deprecated，行为等价于对应的 `--view` 字段/上限；显式使用时会向 stderr 打印一次弃用提示：`--fields`、`--stack-limit`、`--locals-limit`、`--threads-limit`、`--source-limit`、`--output-limit`、`--max-value-length`、`--max-array-preview`、`--filter`。这些选项可以放在子命令前或后，统一由顶层 `preAction` 读取。

## 命令列表

> 顶层只有命令组；旧的平铺命令（`debug`、`step`、`threads`、`await` 等）仍作为隐藏的兼容 alias 可用，并在帮助中标注 deprecated。

### `dap session` — 会话生命周期

```
dap session debug [protocol] [args...]   启动调试会话
dap session stop [session-id]            停止会话（优先全局 --session；与位置参数冲突时报错）
dap session restart [session-id]         重启会话（保留断点）
dap session sessions                     列出所有会话
```

`session debug` 的端口默认值按协议解析（jdwp 5005、dlv 2345、py-debug 5678、js-debug 9229、lldb 12345 等），帮助文本不再固定展示 5005。协议自动检测规则（基于 `--program` 扩展名）：

| 扩展名 | 协议 |
|--------|------|
| `.go` | dlv |
| `.java`, `.class`, `.jar` | jdwp |
| `.py` | debugpy |
| `.js`, `.ts`, `.mjs`, `.cjs` | js-debug |
| 无扩展名, `.out`, `.bin`, `.exe` | lldb |

### `dap exec` — 执行控制

```
dap exec step [direction] [thread-id]     单步执行（--in / --out / --over 互斥）
dap exec continue [thread-id]             继续（--to <file:line[:condition]>，--timeout <ms>）
dap exec pause [thread-id]                暂停
```

`step` 新增互斥标志 `--in` / `--out` / `--over`，位置参数 `direction` 保留兼容。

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

### `dap inspect` — 检查与选择

```
dap inspect <variable> [--frame <index>]                       直接检查变量（默认动作）
dap inspect frame [target] [thread-id] [--up|--down|--index <n>]
dap inspect context [thread-id] [-l <n>]
dap inspect eval <expression> [thread-id] [--frame <index>]
dap inspect threads
dap inspect thread <id>
dap inspect info type <name>
dap inspect info symbol [name] [--thread <id>] [--frame <index>]
dap inspect info target
dap inspect info batch [--thread <id>]
```

`frame` 新增 `--up` / `--down` / `--index <n>`，位置参数 `target` 保留兼容；`info` 拆分为 `type` / `symbol` / `target` / `batch` 子命令，旧的 `dap info <kind>` 形式保留兼容。视图选项统一由全局 `--view` 控制，可放在 `context` 前后。

### `dap daemon` — 常驻 daemon

```
dap daemon start [--idle-timeout <ms>] [--no-auth]
dap daemon status
dap daemon stop
dap daemon await [-t <ms>] [--all]
```

`daemon await` 超时退出码为 124；旧的 `dap await` 保留为兼容 alias。

### `dap output` — 刷新缓冲输出

```
dap output
  -t, --timeout <ms>  等待超时（默认 500）
  -f, --follow        持续跟踪输出（Ctrl+C 停止）
```

### `dap version` — 版本信息

```
dap version [--json]
```

### `dap perf` — 性能分析

命名空间：`capabilities`（alias `list`）、`history`（alias `runs`，含 `list/show/rm/compare/trend`）、`report`、`gate`、`artifacts`，以及 `run` / `doctor` / `diagnose` / `watch` / `probe` / `agent`。`perf list`、`perf compare`、`perf trend` 保留为兼容 alias。

输出参数统一为 `--format {text,json,md,html}` 与 `--output <path>`（`--output-file`、`--out`、`--file` 为兼容别名）；`perf report --format html` 生成单文件 HTML。`--name` 仅用于目标解析，push 类能力的应用名使用 `--app-name`（`--app` 兼容）。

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