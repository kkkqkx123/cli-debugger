# Daemon 剩余任务细化方案

> 前置：`2026-11-28-daemon-integration-remediation.md` 已完成 P0/P1 修复。
> 本文覆盖剩余能力：架构抽象、launch、hit-count、token 认证、自动启动、多项目隔离、进程级 e2e。
> 目标：在不破坏现有 CLI/SDK 行为的前提下，把 daemon 从“持久会话托管”推进到“可 launch、可认证、可多项目、可自动化验证”的完整形态。

## 1. 架构抽象

### 1.1 新增类型

新增 `src/daemon/backend.ts`：

```ts
export interface SessionCapabilities {
  output: boolean;
  launch: boolean;
  hitCount: boolean;
  drainEvents: boolean;
  eventMode: "push" | "poll";
}

export interface EventSource {
  isConnected(): boolean;
  waitForEvent(timeout?: number): Promise<DebugEvent | null>;
  drainEvents?(): DebugEvent[];
}

export interface TargetController {
  readonly managed: boolean;
  stop(): Promise<void>;
}

export interface SessionBackend {
  readonly id: string;
  readonly config: DebugConfig;
  readonly client: DebugProtocol;
  readonly capabilities: SessionCapabilities;
  readonly eventSource: EventSource;
  readonly target: TargetController;
  close(): Promise<void>;
}
```

### 1.2 能力判定

`createSessionBackend(id, config, client, target)` 按协议与客户端能力计算：

| 能力 | 规则 |
| --- | --- |
| `output` | `py-debug` / `debugpy` / `js-debug` / `dap` 为 true |
| `launch` | `jdwp` / `dlv` / `py-debug` / `debugpy` / `js-debug` 支持外部目标；`lldb` 由 bridge 内部 launch，标记 `launch: true` |
| `hitCount` | `jdwp` / `dlv` / `lldb` / DAP 系为 true |
| `drainEvents` | `typeof client.drainEvents === "function"` |
| `eventMode` | 有 `drainEvents` 为 `push`，否则 `poll` |

### 1.3 服务端接入

- `DaemonServer` 增加 `backends: Map<sessionId, SessionBackend>`。
- `debug`：launch → connect → 创建 backend。
- `attach`：返回 `capabilities`，供 CLI/SDK 判断。
- `output`：使用 `backend.capabilities.output`，不再只按协议名硬编码。
- `status`：返回每个会话的 capabilities 摘要。
- `stop`：先关闭客户端，再停止 managed target，最后清理 backend。

## 2. Target launch

### 2.1 配置约定

`DebugConfig` 继续使用 passthrough，新增约定键：

| 键 | 含义 |
| --- | --- |
| `program` | 目标程序/源码/jar |
| `launchArgs` | 传给目标程序的参数 |
| `launchCommand` | 自定义 adapter/目标启动命令，支持 `{host}`/`{port}`/`{program}` 占位符 |
| `launch` | 是否由 daemon 启动目标，默认 true；`--no-launch` 置 false |
| `cwd` | 目标工作目录 |
| `env` | 目标环境变量 |
| `javaPath` | JDWP 使用的 java 可执行文件，默认 `java` |
| `dlvPath` | DLV 可执行文件，默认 `dlv` |
| `pythonPath` | debugpy 使用的 python，默认 `python3` |

### 2.2 协议启动规则

| 协议 | 默认命令 |
| --- | --- |
| JDWP | `java -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=<host>:<port> ...`；`.jar` 用 `-jar`，`.class` 用 `-cp <dir> <Class>`，其他用源码路径 |
| DLV | `dlv --headless --listen=<host>:<port> --api-version=2 --accept-multiclient exec <program> -- <args>` |
| debugpy / py-debug | `python3 -m debugpy --listen <host>:<port> --wait-for-client <program> <args>` |
| js-debug | 必须提供 `launchCommand`（vscode-js-debug adapter），否则明确报错 |
| LLDB | 不外部启动，沿用 bridge 的 launch/attach |

`launchCommand` 优先级最高；若提供则按 shell 词法拆分，并替换占位符。

### 2.3 生命周期

新增 `src/daemon/launch.ts`：

```ts
export interface LaunchSpec {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}
export function buildLaunchSpec(config: DebugConfig): LaunchSpec | null;
export function managedTargetFromSpec(spec: LaunchSpec): ManagedTarget;
export class ManagedTarget implements TargetController {
  readonly managed = true;
  readonly pid?: number;
  stop(): Promise<void>;
}
export async function waitForPort(host, port, timeoutMs, target): Promise<void>;
```

- spawn 使用 `stdio: ["ignore", "pipe", "pipe"]`，保留最后 50 行 stderr 用于失败诊断。
- `waitForPort` 每 100ms 重试；目标提前退出时立即抛错并附带 stderr。
- `stop()` 先 SIGTERM，2 秒后 SIGKILL。
- 连接失败或 daemon 停止时必须回收目标进程，避免孤儿进程。

### 2.4 CLI

- `debug` 增加 `--launch-command <cmd>`、`--no-launch`。
- `--program` 对 JDWP/DLV/DAP 生效；`--attach`/`--pid` 自动禁用 launch。
- 删除“仅 attach”的旧提示，改为真正 launch。
- 未提供 `program` 且未提供 `launchCommand` 时保持纯 attach。

## 3. Hit count

### 3.1 接口

`DebugProtocol.setBreakpoint` 增加可选第 4 参数：

```ts
setBreakpoint(location, condition?, type?, hitCount?: number): Promise<string>
```

### 3.2 协议实现

| 协议 | 实现 |
| --- | --- |
| JDWP | EventRequest.Set 增加 CountFilter（modKind=1，count uint32）；条件表达式通过 Conditional modifier（modKind=2）下发 |
| DLV | `DlvCreateBreakpointParams.HitCond = "== <n>"` |
| LLDB | bridge `setBreakpoint` 传 `ignoreCount = n - 1` |
| DAP | `setBreakpoints` 增加 `hitCondition: String(n)` |

### 3.3 CLI

- `break add --hit-count <n>` 不再提示“忽略”，改为透传。
- 值必须是正整数，否则报错。
- 在 `break list` 中已展示 hitCount（运行时命中次数），保持。

## 4. Token 认证

### 4.1 协议

- `PROTOCOL_VERSION` 固定为 1（开放阶段决定）：不接受任何旧版本数据，也不能更新版本。客户端与服务端严格校验，任何不匹配直接拒绝并返回 `protocol_mismatch`，不做兼容或迁移。
- `hello` 请求增加 `token`；`DaemonServer` 配置 token 后校验，失败返回 `unauthorized`。
- 使用常量时间比较，避免时序侧信道。

### 4.2 文件

新增 `resolveTokenPath(socketPath)`：
- Unix socket：`<socketPath>.token`；
- Windows named pipe：默认 socket 目录下 `cli-debugger-daemon.token`。

### 4.3 生命周期

- standalone 启动时生成 32 字节随机 token，写入 token 文件（0600）。
- `DaemonClient.connect` 读取 token 文件并随 hello 发送。
- 停止时删除 token 文件；下次启动覆盖。
- 测试中的 `DaemonServer` 不配置 token 时不校验，保持现有单测兼容。

## 5. 自动启动

### 5.1 共享实现

新增 `src/daemon/autostart.ts`：

```ts
export async function spawnDaemon(socketPath, options?): Promise<{ pid?: number; logPath?: string }>;
```

- 复用 standalone 路径、日志路径、Detached spawn、25×200ms 就绪探测。
- CLI `daemon start` 改为调用该函数，避免逻辑重复。

### 5.2 触发方式

- CLI 新增 `--auto-start`：`--daemon` 连接失败时自动启动 daemon。
- 环境变量 `CLI_DEBUGGER_AUTO_START=1` 等效。
- SDK `useDaemon(socketPath, { autoStart?: boolean })` 默认 false；显式开启时自动启动。
- 不使用隐式默认，避免脚本意外拉起后台进程。

## 6. 多项目隔离

- 新增 `CLI_DEBUGGER_PROJECT` 与 `--project <name>`。
- `resolveProjectSocketPath(project)` 生成 `cli-debugger-<slug>.sock`，位于默认私有目录。
- 未设置 project 时保持现有单实例默认 socket。
- `--socket` 仍可完全覆盖路径。
- project 名做安全 slug 化，拒绝路径分隔符。

## 7. 进程级 e2e

新增 `tests/daemon-e2e/`：

- 使用构建后的 `dist/cli/index.js` spawn 子进程。
- 覆盖：
  1. `daemon start` → `status` → `stop`；
  2. token 文件存在且 0600；
  3. `--auto-start` 自动拉起并 `daemon stop`；
  4. `--project` 生成独立 socket，互不影响；
  5. `stop <missing>` 返回非零。
- `package.json` 增加 `test:daemon-e2e` 脚本，先 build 再运行。
- 该测试不依赖真实调试器。

## 8. 验收

- `npm run typecheck`、`npm run test:unit`、`npm run build` 全部通过。
- 新增单测覆盖 launch spec、capabilities、token、project 路径、hit-count 参数。
- `test:daemon-e2e` 通过。
- 现有 910 个单测不回归。
- 生成 `cli-debugger-daemon.patch`，`git apply --check` 通过。

## 9. 风险与取舍

- launch 依赖外部 `java`/`dlv`/`python3`/adapter；单测只验证命令构造与端口等待，真实 target 端到端由使用者环境验证。
- js-debug 的 adapter 形态差异大，强制 `launchCommand`，不猜测。
- token 认证解决同用户以外进程的访问，但不做用户级 ACL；socket 目录仍保持 0700。
- 多项目隔离为显式 opt-in，避免改变现有默认单 daemon 的行为。

## 10. 实施状态（2026-11-28）

### 10.1 已完成

| 能力 | 实现 |
| --- | --- |
| SessionBackend/EventSource/TargetController/Capabilities | 新增 `src/daemon/backend.ts`，server 使用 backend 轮询、output 能力判断、stop 回收 |
| launcher | 新增 `src/daemon/launch.ts`；JDWP/DLV/debugpy/js-debug 自定义命令；ManagedTarget SIGTERM/SIGKILL；端口等待与 stderr 诊断 |
| hit-count | JDWP CountFilter、DLV HitCond、LLDB ignoreCount、DAP hitCondition；CLI `--hit-count` 透传并校验 |
| token 认证 | 协议版本固定为 1；standalone 生成 0600 token；client 读取并发送；server 常量时间校验 |
| 自动启动 | CLI `--auto-start`、`CLI_DEBUGGER_AUTO_START=1`、SDK `useDaemon(..., {autoStart:true})` |
| 多项目隔离 | `--project`、`CLI_DEBUGGER_PROJECT`、`resolveProjectSocketPath` |
| 进程级 e2e | `tests/daemon-e2e/` 覆盖生命周期、认证、自动启动、项目隔离、未知会话 |

### 10.2 验证

- `tsc --noEmit`：通过。
- `vitest run src`：66 个测试文件、945 个用例通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：5 个进程级用例通过。
- 手工验证：
  - token 文件 0600，停止后删除；
  - `--auto-start` 自动拉起 daemon；
  - `--project "Demo Proj"` 生成独立 socket；
  - `--launch-command "node fake-dap.mjs {port}"` 成功启动并连接 DAP，daemon 停止后目标端口释放；
  - `break add a.ts:10 --hit-count 3` 经 daemon 透传为 `["a.ts:10", null, "line", 3]`。

## 11. 剩余任务实施（2026-11-29）

### 11.1 协议版本固定为 1

- `PROTOCOL_VERSION` 从 2 改回 1 并固定：开放阶段不接受任何旧数据，也不能更新版本。任何版本不匹配直接返回 `protocol_mismatch`，不做兼容。

### 11.2 JDWP 条件断点（原已知限制 1）

- `setBreakpointRequest` 增加 `condition` 参数，通过 JDWP Conditional modifier（modKind=2，字符串表达式）下发；`setLineBreakpoint` 的 condition 不再忽略。
- 顺带修正两处既有 JDWP 编码错误：Count modifier 实际是 modKind=1（此前误用 2）；`setClassRequest` 的 ClassMatch 是 modKind=5（此前误用 2）。新增 `EventModifierKind` 常量表。
- 注意：HotSpot 对 Conditional modifier 可能返回 NOT_SUPPORTED，由调用方按协议错误处理。

### 11.3 目标进程防孤儿（原已知限制 3）

- POSIX 上 `ManagedTarget` 通过 node watchdog shim（`process.execPath`）代管目标进程：shim 由 daemon 以 `detached: true` spawn（自成进程组），目标加入该组，stdio 直通转发。
- shim 每 200ms 轮询父 pid，daemon 死亡（含 SIGKILL）即对整组 SIGKILL；`stop()` 对整组先 SIGTERM、2 秒后 SIGKILL，目标树（含孙进程）全部回收。
- Windows 无进程组语义，维持直接 spawn；`CLI_DEBUGGER_NO_TARGET_WATCHDOG=1` 可禁用 watchdog。
- 新增单测：watchdog spec 构建、目标进程组整体杀灭（孙进程验证）。

### 11.4 验证（本轮）

- `npm run typecheck`：通过。
- `vitest run src`：66 个测试文件、945 个用例通过（原 941 + 新增 4）。
- `npm run build`：通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：5 个进程级用例通过。

### 11.5 已知限制（更新）

- js-debug 的 adapter 形态差异大，必须显式提供 `launchCommand`。
- token 认证解决同用户之外进程访问，不做用户级 ACL；socket 目录仍为 0700。
- watchdog shim 被 SIGKILL（而非随组回收）时目标仍可能残留；正常 daemon 生命周期（含 SIGKILL daemon）下目标均被回收。

## 12. JDWP modifier 修复与 daemon 收尾（2026-11-29）

### 12.1 Step modifier 修复（`setStepRequest`）

- `setStepRequest` 此前把 Step modifier 误编码为 modKind=1（Count），且缺少 size 参数；VM 会把 threadID 低 32 位当作 Count 解析，单步调试（stepInto/stepOver/stepOut）在真实 JVM 上无法工作。
- 签名改为 `setStepRequest(executor, threadID, size, depth, suspendPolicy?)`，modifier 使用 `EventModifierKind.Step`（modKind=10），数据补全为 `threadID + size(uint32) + depth(uint32)`。
- 新增 `StepSize` 常量（`Min=0` 指令级、`Line=1` 源码行级）；client 的 stepInto/stepOver/stepOut 统一使用 `StepSize.Line`。

### 12.2 ThreadOnly modifier 修复（`setThreadRequest`）

- `setThreadRequest` 此前误用 modKind=4（ClassOnly），thread-start/thread-death 断点（`setThreadBreakpoint` 与 `enableBreakpoint` 重建路径）会把 threadID 当作 referenceTypeID 发送。
- 修正为 `EventModifierKind.ThreadOnly`（modKind=3）。

### 12.3 Modifier 常量表收口

- `EventModifierKind` 补全至 JDWP 规范完整列表（新增 ExceptionOnly=8、FieldOnly=9、Step=10、SourceNameMatch=11）。
- `setMethodRequest`（LocationOnly=7）、`setExceptionRequest`（ExceptionOnly=8）、`setFieldRequest`（FieldOnly=9）改用常量引用，EventRequest.Set 所有 modifier 不再存在硬编码字面量。

### 12.4 daemon 异常退出码

- standalone 的 `uncaughtException` / `unhandledRejection` 路径此前经 `onStopped` 以 `exit(0)` 退出；现改为 `exit(1)`（正常 SIGTERM/SIGINT/shutdown 仍为 0），并兜底 `stop()` 失败时直接 `exit(1)`。

### 12.5 验证（本轮）

- `npm run typecheck`：通过。
- `vitest run src`：66 个测试文件、949 个用例通过（原 945 + 新增 4：Step/ThreadOnly/ExceptionOnly/FieldOnly modifier 编码断言）。
- `npm run build`：通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：5 个进程级用例通过。

### 12.6 已知限制（补充，已在第 13 节解决）

- `ManagedTarget.pid` 为 watchdog shim 的 pid，而非目标进程自身 pid（status/诊断中的 target pid 语义如此）；如需真实目标 pid，需要 shim 与 daemon 之间增加上报通道。→ 已在第 13.1 节解决。
- watchdog shim 自身被单独 SIGKILL（而非随组回收）时目标仍可能残留；正常 daemon 生命周期（含 SIGKILL daemon）下目标均被回收。→ 已在第 13.2 节解决。

## 13. watchdog pid 语义与 shim 残留窗口收口（2026-11-29）

### 13.1 目标 pid 上报通道（解决 12.6 限制 1）

- shim spawn 目标成功后，通过额外 stdio 管道（shim 的 fd 3，daemon 侧 `stdio[3]`）以行协议上报真实目标 pid：`{"targetPid": N}`，上报尽力而为，失败静默。
- `ManagedTarget` 新增 `targetPid` getter：shim 包装时为上报的真实目标 pid（上报到达前为 undefined）；未包装（Windows / `CLI_DEBUGGER_NO_TARGET_WATCHDOG=1`）时等于 `pid`。
- `pid` 的语义在文档注释中固定为"进程组领导 pid"（shim pid），仅用于信号与进程组管理；诊断/展示应使用 `targetPid`。

### 13.2 shim 单独 SIGKILL 的残留窗口（解决 12.6 限制 2）

- 关键依据：shim 由 daemon 以 `detached` spawn，是进程组长，组 id == shim pid；shim 死亡后组 id 依然有效（只要组内还有进程），`kill(-pgid)` 仍可送达幸存进程。
- shim 意外退出（非 stop 流程触发的 exit 事件）时，daemon 对进程组兜底 SIGKILL，收割被孤立的目标及其后代；正常转发路径组已空，kill 返回 ESRCH 无害。兜底实际清掉进程时向 stderr 诊断缓冲写入一条说明。
- `stop()` 的完成判定从"shim exit"改为"进程组清空"（`kill(-pgid, 0)` 以 50ms 轮询）：SIGTERM → 2s 优雅窗口 → SIGKILL → 500ms → 最终扫尾。此前 shim 收到 SIGTERM 立即退出、`stop()` 随即返回，2 秒优雅窗口从未真正生效，目标可能尚在优雅关闭中；同时该判定覆盖 stop 期间 shim 被单独杀死的场景。
- 顺带修复：目标自发退出后遗留孙进程的残留问题（exit 兜底与组清空判定沿同一路径覆盖）。

### 13.3 验证（本轮）

- `npm run typecheck`：通过。
- `npm run lint`：0 errors，告警总数与基线一致（121 warnings，无新增）。
- `vitest run src`：66 个测试文件、953 个用例通过（原 949 + 新增 4：watchdog env 禁用、targetPid 上报、watchdog 禁用时 targetPid 语义、shim 单独 SIGKILL 兜底收割）。
- `npm run build`：通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：5 个进程级用例通过。

### 13.4 已知限制（更新）

- 12.6 的两条限制已解决。
- 目标进程若自行 `setsid` 脱离进程组（守护进程化），组信号无法覆盖，需依赖协议层自身清理。
