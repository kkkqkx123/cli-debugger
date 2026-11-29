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
| JDWP | EventRequest.Set 增加 CountFilter（kind=2，count uint32） |
| DLV | `DlvCreateBreakpointParams.HitCond = "== <n>"` |
| LLDB | bridge `setBreakpoint` 传 `ignoreCount = n - 1` |
| DAP | `setBreakpoints` 增加 `hitCondition: String(n)` |

### 3.3 CLI

- `break add --hit-count <n>` 不再提示“忽略”，改为透传。
- 值必须是正整数，否则报错。
- 在 `break list` 中已展示 hitCount（运行时命中次数），保持。

## 4. Token 认证

### 4.1 协议

- `PROTOCOL_VERSION` 从 1 升到 2，强制旧 daemon 重启。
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
| token 认证 | 协议版本升到 2；standalone 生成 0600 token；client 读取并发送；server 常量时间校验 |
| 自动启动 | CLI `--auto-start`、`CLI_DEBUGGER_AUTO_START=1`、SDK `useDaemon(..., {autoStart:true})` |
| 多项目隔离 | `--project`、`CLI_DEBUGGER_PROJECT`、`resolveProjectSocketPath` |
| 进程级 e2e | `tests/daemon-e2e/` 覆盖生命周期、认证、自动启动、项目隔离、未知会话 |

### 10.2 验证

- `tsc --noEmit`：通过。
- `vitest run src`：66 个测试文件、941 个用例通过。
- `vitest run -c tests/daemon-e2e/vitest.config.ts`：5 个进程级用例通过。
- 手工验证：
  - token 文件 0600，停止后删除；
  - `--auto-start` 自动拉起 daemon；
  - `--project "Demo Proj"` 生成独立 socket；
  - `--launch-command "node fake-dap.mjs {port}"` 成功启动并连接 DAP，daemon 停止后目标端口释放；
  - `break add a.ts:10 --hit-count 3` 经 daemon 透传为 `["a.ts:10", null, "line", 3]`。

### 10.3 已知限制

- JDWP 条件断点表达式仍未通过 Conditional modifier 下发；本次只实现 hit-count。
- js-debug 的 adapter 形态差异大，必须显式提供 `launchCommand`。
- 目标进程由 daemon 直接持有；daemon 被 SIGKILL 时目标可能成为孤儿，需要后续用进程组/父进程死亡信号处理。
- token 认证解决同用户之外进程访问，不做用户级 ACL；socket 目录仍为 0700。
