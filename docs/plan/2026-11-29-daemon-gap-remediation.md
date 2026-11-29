# Daemon 完整性缺口修复计划

> 基线：`main`（2026-11-29 静态审计）。
> 前置：`2026-11-28-daemon-remaining-tasks.md` 的 P0/P1 修复与 launch/token/认证/多项目/自动启动能力已全部落地。
> 本文件针对审计发现的 9 项缺口，按阶段落地可在无真实调试后端环境验证的修复。

## 1. 问题清单

| # | 级别 | 缺口 | 位置 | 本计划处理 |
| --- | --- | --- | --- | --- |
| G1 | 中 | launch 会话的目标进程 stdout/stderr 被 drain 丢弃，daemon 事件缓冲中无程序输出；JDWP/DLV launch 会话的 `output` 命令不可用（仅 DAP output 事件） | `src/daemon/launch.ts` | 阶段 1 |
| G2 | 中 | Windows 命名管道 token 文件共用固定路径，多 daemon 相互覆盖 token 导致认证失败 | `src/ipc/transport.ts` | 阶段 2 |
| G3 | 低 | standalone 支持 `--no-auth`，但 CLI `daemon start` / `spawnDaemon` 未透传 | `src/daemon/autostart.ts`、`src/cli/index.ts` | 阶段 3 |
| G4 | 低 | `status` 返回 `sessionCapabilities`，CLI `daemon status` 未渲染 | `src/cli/index.ts` | 阶段 3 |
| G5 | 低 | idle-timeout 语义为"无请求"，有活跃调试会话时超时也会 stop 并关闭会话/杀 target | `src/daemon/server.ts` | 阶段 4 |
| G6 | 低 | 无会话时 pollLoop 每 50ms 空转查询会话列表 | `src/daemon/server.ts` | 阶段 4 |
| G7 | 低 | 并发 `waitForEvent` 新事件为单播竞争（历史事件独立） | `src/daemon/eventBuffer.ts` | 有意取舍，文档说明 |
| G8 | 低 | `restart` 在 daemon 模式为"可用但未验证"路径；断点恢复仅 location+condition（hitCount 为运行时计数，不可透传） | `src/cli/index.ts` | 保持现状，e2e 覆盖错误路径 |
| G9 | 低 | e2e 仅覆盖生命周期，`--no-auth`、无会话 `output` 错误路径无进程级覆盖 | `tests/daemon-e2e/` | 阶段 5 |

## 2. 阶段方案

### 阶段 1（G1）：launch 会话目标输出捕获

**目标：** daemon 托管的 launch 会话把目标进程 stdout/stderr 按行转发进会话事件缓冲，`output` 命令对 launch 会话可用。

**接口契约：**

```ts
// backend.ts
export interface TargetOutputLine { text: string; stream: "stdout" | "stderr" }
export interface TargetController {
  readonly managed: boolean;
  stop(): Promise<void>;
  /** Drain captured target output lines since the previous call (optional) */
  drainOutput?(): TargetOutputLine[];
}
```

**修改：**

- `launch.ts`：`ManagedTarget` 按 `\r?\n` 拆行缓冲 stdout/stderr（各保留一个 tail），提供 `drainOutput()`；缓冲上限 2000 行防积压；stdout handler 从丢弃改为缓冲；stderr 同时保留 `stderrTail` 诊断用途。
- `backend.ts`：`TargetController` 增加可选 `drainOutput`；`createSessionBackend` 中 target 具备 `drainOutput` 时将 `capabilities.output` 提升为 true（协议 output 事件 + 目标 stdout 双来源统一为一个能力位）。
- `server.ts`：`pollSession` 在连接检查**之前** drain target 输出（断线附近的输出仍被缓冲），转成 `output` 事件（`data: [line]`，与 DAP 修复后的形状一致）push 进会话缓冲。
- `daemon/index.ts`：导出 `TargetOutputLine` 类型。

**验收：** 单测覆盖 drainOutput 按行拆分（stdout/stderr）、backend 能力提升；`output` 命令无需改动（能力判定经 backend capabilities 自然生效）。

### 阶段 2（G2）：Windows 管道 token 隔离

**修改：**

- `transport.ts`：导出纯函数 `pipeTokenFileName(pipeName)`；默认管道 `cli-debugger-daemon` 保持历史文件名 `cli-debugger-daemon.token`，其余管道名 slug 化为 `cli-debugger-<slug>.token`；`resolveTokenPath` 的 Windows 分支改用该函数。

**验收：** 纯函数单测覆盖默认名兼容与 slug 化（Linux 上无需 mock platform）。

### 阶段 3（G3/G4）：CLI 运维增强

**修改：**

- `autostart.ts`：`SpawnDaemonOptions` 增加 `noAuth?: boolean`；`spawnDaemon` 据此追加 `--no-auth` 参数。
- `cli/index.ts`：`daemon start` 增加 `--no-auth`（透传并输出警告提示）；`daemon status` 渲染 `sessionCapabilities` 表（Session/Output/Launch/HitCount/Events）。

### 阶段 4（G5/G6）：idle 语义与轮询降频

**修改：**

- `server.ts` `resetIdleTimer`：存在活跃会话时不启动 idle 计时（idle = 无请求**且**无活跃会话）；`handleRequest` 在响应生成后按最新会话状态再评估一次（覆盖 `debug` 建会话、`stop` 关会话后的状态变化）。
- `server.ts` `pollLoop`：无会话时空转间隔提升为 250ms 常量。

**语义变更记录：** 设置 `--idle-timeout` 后，daemon 不再在有活跃会话时自动退出；需要强制回收时用 `dap daemon stop`。README 同步更新。

### 阶段 5（G9）：e2e 与文档

**修改：**

- `tests/daemon-e2e/lifecycle.test.ts` 新增：
  1. `--no-auth` 启动：token 文件不存在、status 正常、stop 正常；
  2. 无会话时 `output` 命令非零退出并提示 "No active debug session"。
- `README.md`：安全说明补充 launch 会话输出捕获与 `--no-auth`；idle 语义更新为"无请求且无活跃会话"。

## 3. 决策记录

| 决策 | 理由 |
| --- | --- |
| 目标输出走 poll 循环 drain，而非独立流转发 | 复用 daemon 单消费者事件循环，无需新增线程/订阅；200ms 轮询延迟对程序输出可接受 |
| output 事件 `data` 用 `string[]` 单行形状 | 与 remediation 阶段 3 修复后的 DAP output 形状一致，CLI `extractOutputLines` 与 SDK dispatch 零改动 |
| `capabilities.output` 由 backend 统一提升，不改 `output` 命令判定 | CLI/SDK/status 三处消费者读同一能力位，避免双来源判定分叉 |
| token 默认管道名保持历史文件名 | `daemon start` 默认路径行为不变，仅自定义管道名获得隔离 |
| idle 改为"无请求且无活跃会话" | 有活跃调试会话时超时退出会连带杀 target，违背持久会话承诺；强制回收走 `daemon stop` |
| restart 不透传 hitCount | `BreakpointInfo.hitCount` 是运行时命中次数而非配置的目标计数，透传会错误改变断点语义；保持 location+condition 恢复 |
| G7（waitForAny 单播）不改代码 | 多消费者场景的既定契约是 `await + afterSeq`/`events + since`；单播防止新事件双消费 |

## 4. 风险与取舍

- 目标输出缓冲上限 2000 行，超出丢弃最旧行（不参与 `dropped` 计数，属目标侧缓冲）；极端高频输出场景可能截断。
- stderr 并入 output 事件流后不再区分 stream（与 DAP output 事件统一行为一致）；`stderrTail` 诊断能力保留。
- idle 语义变更对依赖"超时自动清理泄漏会话"的用户是行为变化；此类场景应显式 `daemon stop` 或缩短会话生命周期。
- e2e 的 launch→debug→await 真实链路仍依赖外部 java/dlv/python，保持由使用者环境验证（与 remaining-tasks 第 9 节一致）。

## 5. 实施状态（2026-11-29）

### 5.1 已完成

| 阶段 | 内容 | 主要文件 |
| --- | --- | --- |
| 阶段 1 | `ManagedTarget` 按行缓冲 stdout/stderr 并提供 `drainOutput`（上限 2000 行）；`TargetController.drainOutput` 可选能力；`createSessionBackend` 对具备 drainOutput 的 target 提升 `capabilities.output`；`pollSession` 在连接检查前 drain target 输出转 `output` 事件入缓冲 | `src/daemon/launch.ts`、`src/daemon/backend.ts`、`src/daemon/server.ts`、`src/daemon/index.ts` |
| 阶段 2 | 新增 `pipeTokenFileName` 纯函数（token 文件名 = 管道名 slug + `.token`，默认管道自然保持历史文件名）；Windows 管道 token 文件按管道名隔离 | `src/ipc/transport.ts` |
| 阶段 3 | `spawnDaemon` 支持 `noAuth` 透传 `--no-auth`；`daemon start --no-auth`（含警告提示）；`daemon status` 渲染每会话 capabilities 表 | `src/daemon/autostart.ts`、`src/cli/index.ts` |
| 阶段 4 | idle 计时在有活跃会话时挂起（idle = 无请求且无活跃会话）；`handleRequest` 响应后按最新会话状态重评估；无会话时空转间隔 50ms → 250ms | `src/daemon/server.ts` |
| 阶段 5 | e2e 新增 `--no-auth` 启动（无 token 文件）与无会话 `output` 非零退出用例；README 安全说明/idle 语义/能力表同步 | `tests/daemon-e2e/lifecycle.test.ts`、`README.md` |

### 5.2 新增测试

- `launch.test.ts`：目标 stdout/stderr 按行捕获与 drain 清空、部分行缓冲至换行到达。
- `backend.test.ts`：target 具备 drainOutput 时 capabilities.output 提升。
- `paths.test.ts`：默认管道 token 文件名兼容、自定义管道名 slug 隔离、空 slug 回退。
- `tests/daemon-e2e/lifecycle.test.ts`：`--no-auth` 生命周期、无会话 `output` 错误路径。

### 5.3 验证（2026-11-29）

- `npm run typecheck`：通过。
- `npm run lint`：0 errors，121 warnings，与基线持平（实施中新增的 1 处 non-null assertion 已改为窄化判断消除）。
- `vitest run src`：66 个测试文件、959 个用例全部通过（基线 953 + 新增 6）。
- `npm run build`：通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：7 个进程级用例全部通过（基线 5 + 新增 2）。

### 5.4 实施中发现并修正的问题

| 问题 | 根因 | 修正 |
| --- | --- | --- |
| `remediation.test.ts` 2 个用例回归（pollErrors 为空、dropped 为 0） | pollLoop 无会话空转间隔一刀切提到 250ms，daemon 启动后首个会话要等 250ms 才被轮询，120ms 时序窗口内完全轮不到 | 空转间隔改为 `min(250ms, pollIntervalMs)`：新会话感知延迟与轮询间隔同量级，生产默认（200ms）仍比原 50ms 降频 4 倍 |
| `daemon start --no-auth` 透传不生效 | commander 对 `--no-auth` 形式的选项生成的键是 `auth`（默认 true，传旗标后 false），而非 `noAuth` | action 改为读取 `options.auth === false` 推导 noAuth |
| 首版 `pipeTokenFileName` 产生双层 `cli-debugger-` 前缀 | 管道名本身已含 `cli-debugger-` 前缀，实现又拼接了一次 | 语义改为"token 文件名 = 管道名 slug + `.token`"，默认管道自然兼容，自定义管道天然隔离，无特判分支 |
