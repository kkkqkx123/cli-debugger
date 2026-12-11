# CLI 命令划分与参数设置改进计划

## 背景

`dap` CLI 目前按调试域拆分为 session / execution / breakpoints / inspection / daemon / perf 六组命令，架构方向正确。但命令层与参数层仍存在以下问题：

- 顶层命令平铺，`step`、`frame`、`info` 使用位置参数伪装子命令，存在参数歧义。
- `perf` 命名空间内部不对称（`list` 与 `runs list`、`compare/trend` 与历史命令混排）。
- 全局选项过多（19 个，其中 12 个是视图/裁切旋钮），且与子命令同名重复定义。
- 大量枚举参数没有约束，非法值静默降级（例如 `step bogus` 退回 `over`、`perf run --event bogus` 被丢弃）。
- 位置参数解析脆弱（`break add C:\src\a.java:12` 会丢失行号）。
- 存在死参数（`inspect --depth` 从未使用）、重复输出参数（`--out` / `--output-file` / `--file`）。
- 退出码在多处含义冲突（`await` 超时 3 与协议错误 3；`gate` 失败 5 与内部错误 5）。
- 敏感参数（`--jmx-password`）通过命令行传递会进入 shell history 与进程列表。

本计划按“低风险优先、兼容旧语法”的原则分三个阶段推进。阶段一在本仓库内执行并生成 patch；阶段二、三保留为后续任务。

## 目标

1. 参数错误必须显式报错，不再静默降级。
2. 目标选择、能力选项、格式参数有明确约束。
3. 删除无效参数与重复定义，保持旧命令/选项仍可用。
4. 统一退出码与文档。
5. 为后续命令树重构（阶段三）准备稳定的参数契约。

## 任务清单

### 阶段一：参数契约与解析修复（本次执行）

| 编号 | 任务 | 主要文件 | 验收 |
|---|---|---|---|
| P1-1 | 新增断点/运行位置解析模块，支持 Windows 盘符、`file:line:condition` | `src/cli/location.ts` | `C:\src\a.java:12` 解析为文件 `C:\src\a.java`、行号 12；`App.java:42:x>1` 条件为 `x>1` |
| P1-2 | `break add` 使用新解析器，并校验 `--type` 枚举 | `src/cli/commands/breakpoints.ts` | 非法类型报错；Windows 路径断点位置正确 |
| P1-3 | `step` 非法方向报错；`continue --to` 增加 `--timeout` 并校验 | `src/cli/commands/execution.ts` | `dap step bogus` 不执行单步；`continue --to` 使用指定超时 |
| P1-4 | 删除 `inspect --depth`；`frame` 增加 `[thread-id]` | `src/cli/commands/inspection.ts` | `inspect --help` 不再出现 `--depth`；`frame up 42` 作用于线程 42 |
| P1-5 | `context` / `threads` / `break list` 删除与全局重名的选项，统一由全局选项控制 | `inspection.ts`、`breakpoints.ts` | `dap context --stack-limit 3` 仍生效；`--help` 不再出现 “overrides --stack-limit” |
| P1-6 | `debug` 增加协议校验、路径误用提示与 `--pid/--attach` 冲突约束 | `src/cli/commands/session.ts` | `dap debug ./app` 提示使用 `--program`；`--pid` 与 `--attach` 同时给出时拒绝 |
| P1-7 | 新增 perf 参数校验模块：目标互斥、能力选项、格式与枚举 | `src/cli/commands/perf/options.ts` | 同时给 `--pid`/`--port` 报错；`perf run <cap> --event` 对不适用能力报错 |
| P1-8 | `perf run` 接入能力选项校验与枚举校验；`perf` 组统一校验 `--format` | `run.ts`、`shared.ts`、`perf/index.ts` | `--event bogus` / `--format weird` 非零退出并给出候选值 |
| P1-9 | `diagnose` 校验 `--scenario`；`daemon` 子命令删除重复 `--socket/--project` | `diagnosis.ts`、`daemon.ts` | 非法场景报错；`dap daemon start --socket X` 仍可用 |
| P1-10 | `--jmx-password` 优先取环境变量，新增 `--jmx-password-file`，命令行传值给出警告 | `perf/meta.ts`、`perf/index.ts` | `DEBUGGER_PERF_JMX_PASSWORD` 生效；文件读取失败有明确错误 |
| P1-11 | 统一 `await` 超时退出码为 124，`gate` 回归失败为 7 | `daemon.ts`、`perf/history.ts` | 文档与行为一致 |
| P1-12 | 补充单元测试并运行构建/测试 | `src/**/__tests__` | `npm run build`、`npm test` 通过 |

### 阶段二：输出与全局选项收敛（后续）

| 编号 | 任务 | 说明 |
|---|---|---|
| P2-1 | 全局视图旋钮收敛到 `--view <preset>` 与配置文件 `[view]` | 保留旧全局选项一个版本，标注 deprecated |
| P2-2 | 统一输出参数为 `--format {text,json,md,html}` + `--output <path>` | `--out` / `--output-file` / `--file` 作为兼容别名；`report` 使用 `--format html` |
| P2-3 | 主 CLI JSON 输出统一为单文档或带 `type` 的 NDJSON 事件流 | 修复 `{"Protocol Version": ...}` 这类带空格键名 |
| P2-4 | `debug` 的端口默认值按协议显示，不再固定展示 5005 | 帮助文本与运行时一致 |
| P2-5 | `stop` 的位置参数与全局 `--session` 冲突时给出明确提示 | 统一会话指定入口 |

### 阶段三：命令树与 perf 命名空间（大版本）

| 编号 | 任务 | 说明 |
|---|---|---|
| P3-1 | 顶层命令收敛为 `session / exec / break / inspect / daemon / output / perf / version` | 旧命令保留 alias，标注 deprecated 一个版本 |
| P3-2 | `step` 使用 `--in/--out/--over`；`frame` 使用 `--up/--down/--index`；`info` 拆为子命令 | 消除位置参数歧义 |
| P3-3 | perf 命名空间改为 `capabilities / history / report / gate / artifacts` | `perf list`、`perf compare`、`perf trend` 保留 alias |
| P3-4 | daemon 命令声明改为命令属性，不再按名称特判 | 移除 `preAction` 中的 `actionName === "debug"` 字符串判断 |
| P3-5 | `--name` 在 perf 目标解析与 `push.continuous` 应用名之间拆分 | 新增 `--app-name`，`--name` 仅作目标解析 |

## 详细方案

### 1. 位置解析（`src/cli/location.ts`）

统一解析 `file:line[:condition]`：

- 以 `:` 分段，第一个“纯数字段”视为行号。
- 行号之前的段重新用 `:` 连接为文件路径，因此支持 `C:\src\a.java:12`。
- 行号之后的段重新连接为条件，因此支持 `x>1`、`a:b` 这类条件。
- 没有纯数字段时原样返回，兼容 `exception`、`method-entry` 等非行断点。

### 2. 参数约束

- `step`：方向只接受 `in/out/over`，其他值报错并返回。
- `continue --to`：新增 `--timeout <ms>`（默认 30000），超时应用于本地与 daemon 两种等待路径。
- `break add --type`：只接受 `line, exception, method-entry, method-exit, field-access, field-modify, class-load, class-unload, thread-start, thread-death`。
- `debug`：协议必须已注册，未注册时提示可用协议；若值看起来像路径，额外提示使用 `--program`。
- `perf`：
  - 主目标（`--jmx/--remote/--pid/--port/--name/--endpoint`）最多一个，多个同时给出报 `perf.invalid_input`。
  - `--event`：`cpu/wall/alloc/lock`；`--mode`：`cpu/wall/object`；`--capture`：`cpu/memory/gc/system/full`。
  - `--format`：`text/json/md/markdown`，非法值在 perf 组入口统一报错。
  - 能力选项：以 catalog 的 `PerfCapability.options` 为唯一权威，`perf run` 对不适用选项报错并列出该能力支持的选项。

### 3. 选项去重

删除子命令上与全局同名的定义，依赖 Commander 父命令选项收集与 `preAction`：

- `context`：删除 `--fields`、`--stack-limit`、`--locals-limit`、`--threads-limit`、`--source-limit`、`--output-limit`、`--max-value-length`、`--max-array-preview`、`--filter`、`--no-redact`、`--quiet`；保留 `-l/--lines`。
- `threads`、`break list`：删除 `--limit/--filter`。
- `perf list`、`perf agent`：删除重复 `--json`（由 `targetFlags` 提供）。
- `daemon start/status/stop`：删除 `--socket/--project`（由全局选项提供）。

已验证 Commander 会将子命令之后的父级选项收集到父命令，`preAction` 读取不受影响。

### 4. 敏感参数

- 优先级：`DEBUGGER_PERF_JMX_PASSWORD` > `--jmx-password-file` > `--jmx-password`。
- 命令行直接传密码时向 stderr 打印警告，建议改用环境变量或文件。
- 文档注明 CLI 传值会进入 shell history 与进程列表。

### 5. 退出码

| 退出码 | 含义 | 来源 |
|---|---|---|
| 0 | 成功 | 全部 |
| 1 | 输入错误 / 常规错误 | 主 CLI `InputError`、参数校验 |
| 2 | 连接错误 / 目标不可达 | 主 CLI `ConnectionError`、perf 目标错误 |
| 3 | 协议错误 / 工具不可用 | 主 CLI `ProtocolError`、perf `tool_not_found` |
| 4 | 命令失败 / 权限不足 | 主 CLI `CommandError`、perf `permission_denied` |
| 5 | 内部错误 | 主 CLI `InternalError` |
| 6 | 告警触发 | `perf watch --fail-on-alert` |
| 7 | 门禁失败 | `perf gate` |
| 124 | 等待超时 | `dap await` |
| 130 | 用户中断 | SIGINT |

## 验证

```powershell
npm run typecheck
npm run build
npm test
node dist/cli/index.js --help
node dist/cli/index.js context --help
node dist/cli/index.js perf run --help
node dist/cli/index.js debug ./app
node dist/cli/index.js perf run checkup --pid 1 --event bogus --format weird
node dist/cli/index.js perf run checkup --pid 1 --port 8080
```

## 兼容性说明

- 阶段一保留所有旧命令与旧选项拼写，只新增校验与少量选项。
- `perf run` 的严格选项校验可能拒绝此前静默忽略的选项；这是预期行为，错误信息会给出支持列表。
- 阶段二、三的命名调整必须保留 alias 至少一个发布周期。

## 执行记录

- [x] 计划文档创建
- [x] 位置解析模块与测试
- [x] 断点解析与类型校验
- [x] 执行命令参数校验与超时
- [x] 检查命令死参数与重复选项清理
- [x] debug 协议校验与冲突约束
- [x] perf 目标/能力/格式校验
- [x] daemon 与 JMX 参数改进
- [x] 退出码统一与文档同步
- [x] 构建、测试与 patch 生成