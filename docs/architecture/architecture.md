# 项目架构

## 目录结构

```
src/
├── index.ts                 # 库入口：types + SessionManager + SDK，并注册内置协议
├── types/                   # 跨层数据契约
│   ├── config.ts            # DebugConfig (Zod), AppConfig, PerfConfig
│   ├── debug.ts             # ThreadInfo, StackFrame, BreakpointInfo, Variable, DebugEvent
│   ├── metadata.ts          # VersionInfo, Capabilities
│   └── perf.ts              # PerfTargetHint 等跨域契约
├── protocol/                # 协议层（核心）
│   ├── index.ts             # 导出协议实现并自动注册
│   ├── base.ts              # DebugProtocol 接口定义
│   ├── extended.ts          # ExtendedDebugProtocol（可选高级能力）
│   ├── client.ts            # 协议注册表与客户端工厂
│   ├── errors.ts            # APIError, 错误码
│   ├── jdwp/ dlv/ lldb/ dap/ py-debug/ js-debug/
│   └── ...
├── cdp/                     # 共享 CDP transport（js-debug 与 perf 共用）
├── session/manager.ts       # 会话生命周期、活动线程/帧状态
├── daemon/                  # 持久会话服务
│   ├── server.ts client.ts protocol.ts
│   ├── remoteProtocol.ts    # 把 daemon 客户端包装成 DebugProtocol
│   ├── backend.ts launch.ts autostart.ts
│   └── eventBuffer.ts standalone.ts
├── ipc/                     # length-prefixed JSON IPC 与 socket/token 路径
├── sdk/                     # 公共编程 API
│   ├── debugger.ts events.ts
│   ├── query/ assert/ format/ config/
│   └── perf/
├── perf/                    # 性能分析域
│   ├── analysis/            # 通用分析器、native 符号化
│   ├── profilers/           # 按语言划分的 profiler
│   ├── parsers/ tools/ runners/ compose/ diagnostics/
│   ├── types/ catalog/ gate/ target/ output/ jmx/ runtime/
│   └── index.ts
├── cli/
│   ├── index.ts             # Commander 程序装配与 daemon preAction
│   ├── context.ts           # CliContext（共享状态 + 会话辅助方法）
│   ├── formatter.ts         # CLI 输出
│   └── commands/            # session / execution / breakpoints / inspection / daemon / perf
└── platform/                # 进程发现（供 perf target 解析）
```

## 分层与依赖方向

```
types/  ←  protocol/  ←  session/  ←  daemon/  ←  cli/
   ↑          ↑            ↑           ↑
   └──────  cdp/           sdk/ ───────┘
              ↑
           perf/  ──→  platform/
```

约束：

- `types/` 不依赖任何业务层。
- `protocol/` 不得 import `perf/`、`cli/` 或 `daemon/`。
- `perf/` 只能依赖 `types/`、`cdp/`、`platform/`；不得依赖 `cli/` 或 `daemon/`。
- `cli/` 通过 `session/`、`sdk/`、`daemon/` 操作调试能力，不直接依赖具体协议实现。

## 核心架构：协议插件系统

### DebugProtocol 接口（src/protocol/base.ts）

所有调试协议必须实现的核心接口，按功能分组：

```typescript
interface DebugProtocol {
  // 生命周期
  connect(): Promise<void>;
  close(): Promise<void>;
  isConnected(): boolean;

  // 元数据
  version(): Promise<VersionInfo>;
  capabilities(): Promise<Capabilities>;
  protocolName(): string;
  supportedLanguages(): string[];

  // 线程管理
  threads(): Promise<ThreadInfo[]>;
  stack(threadId: string): Promise<StackFrame[]>;
  threadState(threadId: string): Promise<string>;

  // 执行控制
  suspend(threadId?: string): Promise<void>;
  resume(threadId?: string): Promise<void>;
  stepInto(threadId: string): Promise<void>;
  stepOver(threadId: string): Promise<void>;
  stepOut(threadId: string): Promise<void>;

  // 断点管理
  setBreakpoint(location: string, condition?: string, type?: string): Promise<string>;
  removeBreakpoint(id: string): Promise<void>;
  clearBreakpoints(): Promise<void>;
  breakpoints(): Promise<BreakpointInfo[]>;

  // 变量检查
  locals(threadId: string, frameIndex: number): Promise<Variable[]>;
  fields(objectId: string): Promise<Variable[]>;
  setField(objectId: string, fieldId: string, value: unknown): Promise<void>;

  // 事件处理
  waitForEvent(timeout?: number): Promise<DebugEvent | null>;
}
```

### ExtendedDebugProtocol（src/protocol/extended.ts）

可选高级功能接口，包含 `eval`, `enableBreakpoint`, `getTypeInfo`, `getSymbol`, `getTargetMetadata`, `resolvePerfTargetHint` 等。协议通过 `supportsFeature()` 声明支持哪些功能。

### 协议注册机制（src/protocol/client.ts）

```typescript
// 自动注册（在 src/protocol/index.ts 中）
registerProtocol("jdwp", (config) => new JDWPClient(config));
registerProtocol("dlv", (config) => new DlvClient(config));
registerProtocol("lldb", (config) => new LLDBClient(config));
registerProtocol("debugpy", (config) => new DebugPyClient(config));
registerProtocol("js-debug", (config) => new JsDebugClient(config));

// 使用
const client = await createClient({ protocol: "dlv", host: "127.0.0.1", port: 2345 });
```

### 会话管理（src/session/manager.ts）

`SessionManager` 管理多会话：

- `createSession(config)` → session ID
- `closeSession(id?)` / `closeAllSessions()`
- `getActiveThread()` / `setActiveThread(id)`
- `getActiveFrameIndex()` / `setActiveFrameIndex(index)`
- `listSessions()` → `SessionInfo[]`
- `getExtendedClient()` → `ExtendedDebugProtocol | undefined`

### CLI 上下文（src/cli/context.ts）

`CliContext` 持有 CLI 的共享状态（session manager、输出模式、daemon 连接、上下文行数），并封装 `requireClient`、`loadSessionState`、`saveSessionState`、`resolveThreadId`、`buildAutoContext`、`emitAutoContext` 等辅助方法。命令组通过参数接收 `Command`，统一使用 `context` 单例，不再依赖模块级全局变量。

### 数据流

```
CLI (Commander) → CliContext → SessionManager → DebugProtocol → 协议客户端 → 远程调试适配器
                                      ↑
                               registerProtocol() 工厂

Daemon 模式下：
CLI → DaemonClient (IPC) → DaemonServer → SessionManager → DebugProtocol
```

### 类型集中管理

所有跨层公共类型定义在 `src/types/`，`src/protocol/types.ts` 只是重导出。`DebugConfig` 使用 Zod 做运行时验证。

```typescript
// DebugConfig 由 Zod 验证
export const DebugConfigSchema = z.object({
  protocol: z.string().min(1).default("jdwp"),
  host: z.string().min(1).default("127.0.0.1"),
  port: z.number().int().positive().default(5005),
  timeout: z.number().int().positive().default(30000),
});
```

### 错误处理（src/protocol/errors.ts）

统一的错误体系：

```typescript
enum ErrorType { ConnectionError, ProtocolError, CommandError, InputError, InternalError }
class APIError extends Error { type, code, context }
```
