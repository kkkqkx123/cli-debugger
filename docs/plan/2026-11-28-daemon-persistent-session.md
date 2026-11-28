# Daemon 持久会话与功能补齐实施计划

> **For agentic workers:** 本计划按阶段（Task）顺序执行，每个阶段以独立可测试的交付物收尾。步骤使用 checkbox（`- [ ]`）语法跟踪。

**Goal:** 为 cli-debugger 补齐与 debugger-cli 对比后的功能差距：SDK 层 daemon 持久会话 + IPC、事件缓冲与 `await` 语义、CLI 可选 daemon 模式，以及 CLI 命令缺口（frame 导航、断点 enable/disable、--hit-count、--condition）。

**Architecture:** daemon 实现放在 SDK 层（`src/daemon/`），底层 IPC 传输独立成 `src/ipc/`。daemon 服务端托管现有 `SessionManager` 并以轮询循环作为唯一事件消费者，将事件写入带单调序号的有界缓冲。CLI 通过"远程协议适配器"（`DaemonProtocolClient implements DebugProtocol`）透明接入 daemon：`SessionManager` 注入客户端工厂后，所有既有命令代码零改动即可工作在 daemon 模式。默认仍为无状态直连模式（JDWP/DLV 远程场景零开销），仅 LLDB 本地与程序 launch 场景需要 `--daemon`。

**Tech Stack:** TypeScript 5.9 (ESM)、Node.js ≥22 (`node:net` 跨平台 Unix socket/Named pipe)、Commander、Vitest、Zod。

## Global Constraints

- 原生协议实现（JDWP/DLV/LLDB）保持现状，不新增协议能力。
- py-debug、js-debug 桩实现保持现状。
- 不新增 npm 运行时依赖（`node:net` / `node:os` / `node:path` / `node:process` / `node:fs` 已内置）。
- 遵循现有代码风格：2 空格缩进、双引号、文件头 `/** ... */` 注释、`// ─── Section ───` 分区、分号结尾。
- 新代码不写行内注释（除非复杂算法必要）。
- 所有导出经 `src/index.ts` 或模块 `index.ts` 汇出；`package.json` exports 增加 `./daemon`。
- 测试框架 Vitest，单测放在 `src/**/__tests__/`，禁止依赖真实调试后端（用 mock protocol client）。
- 不执行 git commit（用户未要求提交）。

## File Structure

```
src/
├── ipc/                          # 阶段2：底层 IPC 传输（与 daemon 协议无关）
│   ├── transport.ts              # length-prefixed JSON 帧编解码 + IpcServer/IpcClient
│   └── index.ts
├── daemon/                       # 阶段1/3：事件缓冲 + daemon 协议与服务
│   ├── eventBuffer.ts            # 阶段1：有界、单调序号事件缓冲（SDK 与 daemon 共用）
│   ├── protocol.ts               # 阶段3：IPC 消息类型（IpcRequest/IpcResponse/命令名常量）
│   ├── server.ts                 # 阶段3：DaemonServer（托管 SessionManager + 事件轮询 + 分发）
│   ├── remoteProtocol.ts         # 阶段3：DaemonProtocolClient（DebugProtocol 远程适配器）
│   ├── client.ts                 # 阶段3：DaemonClient（面向 CLI/SDK 的 request 封装 + 生命周期）
│   ├── paths.ts                  # 阶段3：socket 路径解析（环境变量覆盖）
│   └── index.ts
├── session/
│   └── manager.ts                # 修改：setClientFactory 注入点 + enable/disable 断点模拟
├── cli/
│   └── index.ts                  # 修改：--daemon 全局选项、daemon 子命令、await、frame、enable/disable
└── index.ts                      # 修改：导出 daemon API
```

## 接口契约（跨阶段共享）

```ts
// src/daemon/eventBuffer.ts
export interface BufferedEvent { seq: number; event: DebugEvent }
export const STOP_EVENT_TYPES: readonly string[];      // ["breakpoint","exception","step","pause","thread-stopped","stopped"]
export class EventBuffer {
  constructor(capacity = 1000);
  push(event: DebugEvent): BufferedEvent;
  since(seq: number): BufferedEvent[];                  // seq 之后（不含）的全部事件
  latest(): BufferedEvent | undefined;
  size(): number;
  clear(): void;
  waitForStop(afterSeq: number, timeoutMs: number): Promise<BufferedEvent | null>;
  waitForAny(timeoutMs: number): Promise<BufferedEvent | null>;
}

// src/ipc/transport.ts
export function frameEncode(payload: object): Buffer;              // 4 字节大端长度 + JSON
export function frameDecoder(): (chunk: Buffer) => object[];       // 流式拆帧
export interface IpcConnection { send(msg: object): void; close(): void; onData(cb: (msg: object) => void): void; }
export interface IpcServerHandle { path: string; connections(): IpcConnection[]; close(): Promise<void>; }
export function resolveSocketPath(raw?: string): string;           // Windows → named pipe；POSIX → socket 文件
export function createIpcServer(path: string, onConnection: (conn: IpcConnection) => void): Promise<IpcServerHandle>;
export function createIpcConnection(path: string): Promise<IpcConnection>;

// src/daemon/protocol.ts
export interface IpcRequest  { id: number; command: string; params?: Record<string, unknown>; sessionId?: string }
export interface IpcResponse { id: number; ok: boolean; result?: unknown; error?: { code: string; message: string } }
export const DaemonCommands = { /* 命令名常量 */ } as const;

// src/daemon/server.ts
export interface DaemonServerOptions { socketPath?: string; eventBufferCapacity?: number; pollIntervalMs?: number }
export class DaemonServer {
  constructor(options?: DaemonServerOptions, manager?: SessionManager);
  start(): Promise<{ socketPath: string }>;
  stop(): Promise<void>;
  get socketPath(): string;
}

// src/daemon/client.ts
export class DaemonClient {
  static connect(socketPath?: string, timeoutMs?: number): Promise<DaemonClient>;
  request(command: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  awaitStop(timeoutMs?: number, sessionId?: string): Promise<unknown>;
  events(since?: number, sessionId?: string): Promise<unknown>;
  status(): Promise<unknown>;
  shutdown(): Promise<void>;      // 停止 daemon
  close(): void;                  // 仅断开本连接
}

// src/daemon/remoteProtocol.ts
export class DaemonProtocolClient implements DebugProtocol { /* 全部方法转发 IPC；close=stop session */ }
export function remoteClientFactory(daemon: DaemonClient): ProtocolFactory;

// src/session/manager.ts 新增
setClientFactory(factory: (config: DebugConfig) => Promise<DebugProtocol>): void;
clearClientFactory(): void;
async enableBreakpoint(id: string): Promise<void>;   // 优先 extended.enableBreakpoint，否则 setBreakpoint 恢复
async disableBreakpoint(id: string): Promise<void>;  // 优先 extended.disableBreakpoint，否则记录+removeBreakpoint
```

---

### Task 1: 事件缓冲 EventBuffer

**Files:**
- Create: `src/daemon/eventBuffer.ts`
- Test: `src/daemon/__tests__/eventBuffer.test.ts`

**Interfaces:** Produces `EventBuffer` / `BufferedEvent`（Task 3、4 依赖）。

- [x] Step 1: 编写失败测试（push/since/latest/容量淘汰/clear/waitForStop 超时与命中）
- [x] Step 2: `npx vitest run src/daemon/__tests__/eventBuffer.test.ts` 确认失败
- [x] Step 3: 实现 `eventBuffer.ts`
- [x] Step 4: 测试通过

### Task 2: IPC 传输层

**Files:**
- Create: `src/ipc/transport.ts`, `src/ipc/index.ts`
- Test: `src/ipc/__tests__/transport.test.ts`

**Interfaces:** Produces `frameEncode/frameDecoder/resolveSocketPath/createIpcServer/createIpcConnection`（Task 3 依赖）。

- [x] Step 1: 编写失败测试（帧编解码回环、跨 chunk 拆帧、真实 socket 回环、大消息 1MB）
- [x] Step 2: 确认失败
- [x] Step 3: 实现 transport（`node:net`，length-prefixed JSON，POSIX socket / Windows named pipe）
- [x] Step 4: 测试通过

### Task 3: Daemon 服务端、远程协议适配器与客户端

**Files:**
- Create: `src/daemon/protocol.ts`, `src/daemon/paths.ts`, `src/daemon/server.ts`, `src/daemon/remoteProtocol.ts`, `src/daemon/client.ts`, `src/daemon/index.ts`
- Modify: `src/session/manager.ts`（setClientFactory 注入点）、`src/index.ts`（导出）、`package.json`（exports 增加 `./daemon`）
- Test: `src/daemon/__tests__/server.test.ts`, `src/daemon/__tests__/remoteProtocol.test.ts`, `src/session/__tests__/manager-factory.test.ts`

**Interfaces:** Consumes Task 1/2 产出；Produces `DaemonServer/DaemonClient/DaemonProtocolClient/remoteClientFactory/DaemonCommands`（Task 4 依赖）。

- [x] Step 1: 编写失败测试：
  - server：mock 协议注册 → debug/continue/threads/break.add 等命令分发；事件轮询写入缓冲；`events`/`await` 命令；stop 关闭 session；多 session
  - remoteProtocol：全部 DebugProtocol 方法经 IPC 往返（配对真实 server 验证）
  - manager factory：注入 factory 后 createSession 使用注入的 client
- [x] Step 2: 确认失败
- [x] Step 3: 实现 protocol/paths/server/remoteProtocol/client + SessionManager 注入点
- [x] Step 4: 测试通过

### Task 4: CLI daemon 模式与 await

**Files:**
- Modify: `src/cli/index.ts`（全局 `--daemon/--socket` 选项、`daemon start/stop/status` 子命令、`await` 命令、`sessions` 命令 daemon 分支）

**Interfaces:** Consumes Task 3 产出；`daemon start` 以 detached 子进程运行 `src/daemon/standalone.ts`。

- Create: `src/daemon/standalone.ts`（可执行入口：启动 DaemonServer 并常驻，收到 shutdown 命令退出）
- [x] Step 1: 实现（先实现后测，CLI 层以 Task 6 手动/e2e 验证为主）
- [x] Step 2: `npm run typecheck` 通过

### Task 5: CLI 命令补齐

**Files:**
- Modify: `src/cli/index.ts`（`frame <n>|up|down`、`break enable/disable`、`break add --condition/--hit-count`）

**Interfaces:** Consumes `sessionManager.setActiveFrameIndex/getActiveFrameIndex`（已有）与 `enableBreakpoint/disableBreakpoint`（Task 3 加入 SessionManager）。

- [x] Step 1: 实现 `frame` 命令（设置 activeFrameIndex，输出该帧 locals 与上下文）
- [x] Step 2: 实现 `break enable/disable`（优先 extended 能力，否则 SessionManager 模拟）
- [x] Step 3: `break add` 增加 `--condition`（优先于内联解析）与 `--hit-count`（协议不支持时提示）
- [x] Step 4: `npm run typecheck` 通过

### Task 6: 全量验证

- [x] Step 1: `npm run typecheck`
- [x] Step 2: `npm run test:unit`
- [x] Step 3: 构建 `npm run build` 成功

---

## 决策记录

| 决策 | 理由 |
|------|------|
| daemon 放 SDK 层（src/daemon），CLI 仅薄封装 | 符合现有 protocol → session → sdk → cli 分层；第三方程序可直接复用 |
| 保留无状态直连为默认模式 | JDWP/DLV 远程调试状态在目标端维护，强制 daemon 是倒退；`--daemon` 仅覆盖 LLDB 本地与 launch 场景 |
| DaemonProtocolClient 实现 DebugProtocol 转发 | CLI 全部既有命令代码零改动接入 daemon；SessionManager 只需一个工厂注入点 |
| 事件轮询唯一消费者 + 缓冲 | 避免 CLI 与 daemon 双消费者竞争 waitForEvent；`await`/`events`/`output` 全部从缓冲读取 |
| enable/disable 优先 extended 能力、退化模拟 | ExtendedDebugProtocol 已定义可选方法（FeatureNames.EnableDisableBreakpoint），原生协议不改动 |
| hit-count 透传策略 | 基础 DebugProtocol.setBreakpoint 无 hitCount 参数；若 extended 客户端未提供则明确提示不支持，不静默忽略 |
| socket 路径 | 默认 `${os.tmpdir()}/cli-debugger-daemon.sock`（Windows 为 named pipe `\\.\pipe\cli-debugger-daemon`），`CLI_DEBUGGER_SOCK` 环境变量与 `--socket` 选项可覆盖 |
