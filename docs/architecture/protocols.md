# 协议开发指南

本指南覆盖各协议实现的开发细节：JDWP、Delve、LLDB 与 DAP 家族。通用 `DebugProtocol` 接口见 `architecture.md`，测试 Mock 写法见 `testing-guide.md`，远端与路径约定见 `../guides/deployment.md`。

## JDWP 协议指南

### 概述

JDWP (Java Debug Wire Protocol) 通过 TCP Socket 与 JVM 调试接口通信。协议实现位于 `src/protocol/jdwp/`。

### 文件结构

```
jdwp/
├── index.ts              # 导出
├── client.ts             # JDWPClient - 实现 DebugProtocol
├── event.ts              # 事件解析（断点、单步、异常等）
├── handshake.ts          # JDWP 握手
├── codec.ts              # 包编解码
├── reader.ts             # Buffer 读取工具
├── vm.ts                 # VM 命令（Version, ClassByName, IDSizes, AllThreads 等）
├── thread.ts             # 线程命令（GetName, GetStatus, Suspend, Resume, GetStack 等）
├── stack-frame.ts        # 栈帧命令（GetValues）
├── reference-type.ts     # 引用类型命令（GetMethods, GetFields, GetValues 等）
├── method.ts             # 方法命令（GetLineTable, GetVariableTable）
├── object-reference.ts   # 对象引用命令
├── class-type.ts         # 类类型命令
├── array-reference.ts    # 数组引用命令
├── class-loader-reference.ts  # 类加载器引用
├── class-object-reference.ts  # 类对象引用
├── string-reference.ts   # 字符串引用
├── module-reference.ts   # 模块引用
├── thread-group-reference.ts  # 线程组引用
└── protocol/             # JDWP 协议常数和类型
    ├── index.ts
    ├── constants.ts      # 命令集/命令码、事件类型、错误码
    ├── types.ts          # JDWP 内部类型
    └── utils.ts
```

### JDWP 包格式

JDWP 使用二进制包格式：

```
包头 (11 bytes):
  - length:     4 bytes (uint32) - 总包长度（含包头）
  - id:         4 bytes (uint32) - 包 ID
  - flags:      1 byte  - 0x00=命令, 0x80=回复
  - commandSet: 1 byte  - (仅命令包) 命令集
  - command:    1 byte  - (仅命令包) 命令码
  - errorCode:  4 bytes - (仅回复包) 错误码
数据载荷: (length - 11) bytes
```

### 事件机制

JDWP 事件由 JVM 主动推送给客户端。`event.ts` 实现事件解析：

```typescript
export function parseEvent(data: Buffer, idSizes: IDSizes): DebugEvent | null
```

#### 事件类型

| 事件 | 类型码 | 关键字段 |
|------|--------|----------|
| SingleStep | 1 | requestID, threadID, location, typeTag, classID, methodID, codeIndex |
| Breakpoint | 2 | requestID, threadID, location, typeTag, classID, methodID, codeIndex |
| Exception | 4 | requestID, threadID, location, exception 等 |
| ThreadStart | 6 | requestID, threadID |
| ThreadDeath | 7 | requestID, threadID |
| ClassLoad | 8 | requestID, threadID, refTypeID |
| ClassUnload | 9 | requestID, threadID, refTypeID |
| MethodEntry | 10 | requestID, threadID, typeTag, classID, methodID |
| MethodExit | 11 | requestID, threadID, typeTag, classID, methodID |
| FieldAccess | 20 | requestID, threadID, typeTag, classID, methodID, fieldID |
| FieldModification | 21 | requestID, threadID, typeTag, classID, methodID, fieldID, value |

#### 事件测试数据构建

Breakpoint 和 SingleStep 事件需要完整的 38 字节数据结构：

```typescript
// 事件头: suspendPolicy(1B) + eventCount(4B)
// 每个事件: eventKind(1B) + suspendPolicy(1B) + requestID(4B) + threadID(8B) + location(8B) + typeTag(1B) + classID(8B) + methodID(8B) + codeIndex(8B)
Buffer.concat([
  Buffer.from([0x01]),      // suspendPolicy: ALL
  Buffer.from([0x00, 0x00, 0x00, 0x01]), // eventCount: 1
  Buffer.from([0x02]),      // eventKind: Breakpoint (2)
  Buffer.from([0x01]),      // resumePolicy
  Buffer.from([0x00, 0x00, 0x00, 0x01]), // requestID
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]), // threadID
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]), // location (classID)
  Buffer.from([0x00]),      // typeTag
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]), // classID
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]), // methodID
  Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), // codeIndex
]);
```

### ID 大小

ID 大小在连接时从 JVM 获取：

```typescript
interface IDSizes {
  fieldIDSize: number;
  methodIDSize: number;
  objectIDSize: number;
  referenceTypeIDSize: number;
  frameIDSize: number;
}
```

默认均为 8 字节。测试中构建 Buffer 时需要注意 IDSize 的一致性。

### 断点类型

JDWPClient 支持多种断点类型：

| 类型 | 对应 Event | 实现函数 |
|------|--------|----------|
| `line` | Breakpoint | `setLineBreakpoint` |
| `method-entry` | MethodEntry | `setMethodBreakpoint` |
| `method-exit` | MethodExit | `setMethodBreakpoint` |
| `exception` | Exception | `setExceptionBreakpoint` |
| `field-access` | FieldAccess | `setFieldBreakpoint` |
| `field-modify` | FieldModification | `setFieldBreakpoint` |
| `class-load` | ClassLoad | `setClassBreakpoint` |
| `class-unload` | ClassUnload | `setClassBreakpoint` |
| `thread-start` | ThreadStart | `setThreadBreakpoint` |
| `thread-death` | ThreadDeath | `setThreadBreakpoint` |

### JDWPClient 关键实现

#### 连接流程
1. 创建 TCP Socket
2. 执行 JDWP 握手（`performHandshake`）
3. 获取 ID sizes（`vm.getIDSizes`）

#### 命令执行模式
所有命令都通过 `executeCommand<T>` 方法执行：

```typescript
private async executeCommand<T>(
  fn: (executor: JDWPCommandExecutor) => Promise<T>,
): Promise<T>
```

`JDWPCommandExecutor` 提供 `sendPacket`、`readReply`、`idSizes` 接口。

#### 事件等待

```typescript
async waitForEvent(timeout?: number): Promise<DebugEvent | null>
```

通过 `waitForEventInternal` 读取 JVM 推送的事件包，使用 `event.parseEvent()` 解析。

#### 错误处理

JDWP 错误码通过 `mapJDWPError()` 映射到内部 `ErrorType`/`ErrorCodes`，并通过 `handleProtocolError()` 抛出 `APIError`。

### 测试注意事项

- E2E 测试需要真实 JVM 环境
- 事件测试需要构建精确的二进制数据

## Delve (DLV) 协议指南

### 概述

DLV 协议通过 JSON-RPC 2.0 与 Delve Go 调试器通信。协议实现位于 `src/protocol/dlv/`。

### 文件结构

```
dlv/
├── index.ts         # 导出所有 API 模块
├── types.ts         # DlvGoroutine, DlvStackFrame, DlvBreakpoint 等类型
├── rpc.ts           # DlvRpcClient - JSON-RPC 通信层
├── client.ts        # DlvClient - 实现 DebugProtocol + ExtendedDebugProtocol
├── extension.ts     # GoDebugExtension 接口
└── api/             # 按功能分组的 RPC API 调用封装
    ├── debugger.ts      # RPCServer.State, RPCServer.Command, RPCServer.Version
    ├── breakpoint.ts    # RPCServer.ListBreakpoints, RPCServer.CreateBreakpoint
    ├── stack.ts         # RPCServer.Stacktrace, 帧导航
    ├── variable.ts      # RPCServer.ListLocalVars, RPCServer.Eval
    ├── goroutine.ts     # RPCServer.ListGoroutines, RPCServer.GetGoroutine
    ├── info.ts          # RPCServer.ListFunctions/Packages/Sources/Types
    ├── checkpoint.ts    # RPCServer.Create/List/ClearCheckpoint
    ├── config.ts        # RPCServer.Get/SetConfig
    └── misc.ts          # RPCServer.DumpCore, RPCServer.Rebuild, RPCServer.GetTarget
```

### JSON-RPC 通信模式

`DlvRpcClient` 通过 TCP Socket 连接 Delve，使用换行符分隔的 JSON-RPC 2.0 消息。

```typescript
// 调用格式
const result = await rpc.call<T>("RPCServer.MethodName", [params]);
```

### RPC 返回封装模式（关键！）

DLV RPC 的返回值总是封装在 PascalCase 字段名对象中。这是测试中最容易出错的地方。

```typescript
// 正确的调用和解析模式
const result = await rpc.call<{ Frames: DlvStackFrame[] }>("RPCServer.Stacktrace", [{ goroutineID: 1, depth: 50 }]);
return result.Frames;  // 从封装对象中提取数组

// 常见封装字段映射
rpc.call("RPCServer.Stacktrace")     → { Frames: DlvStackFrame[] }
rpc.call("RPCServer.ListLocalVars")  → { Variables: DlvVariable[] }
rpc.call("RPCServer.ListFunctionArgs") → { Args: DlvVariable[] }
rpc.call("RPCServer.ListBreakpoints") → { Breakpoints: DlvBreakpoint[] }
rpc.call("RPCServer.ListPackages")   → { Packages: string[] }
rpc.call("RPCServer.ListSources")    → { Sources: string[] }
rpc.call("RPCServer.ListTypes")      → { Types: DlvTypeInfo[] }
rpc.call("RPCServer.ListDynamicLibraries") → { Libraries: DlvLibrary[] }
rpc.call("RPCServer.State")          → { State: DlvDebuggerState } 或直接 DlvDebuggerState
rpc.call("RPCServer.ListGoroutines") → { Goroutines: DlvGoroutine[], Nextg: number, GroupBy: ... }
rpc.call("RPCServer.Version")        → { DelveVersion: string, APIVersion: string }
rpc.call("RPCServer.Command")        → { State: DlvDebuggerState }
rpc.call("RPCServer.CreateBreakpoint") → DlvBreakpoint (直接返回)
```

#### `RPCServer.State` 的特殊处理

`getState` 和 `getStateWithNext` 需要处理两种返回格式：

```typescript
// src/protocol/dlv/api/debugger.ts
export async function getState(rpc: DlvRpcClient): Promise<DlvDebuggerState> {
  const result = await rpc.call<{ State?: DlvDebuggerState } | DlvDebuggerState>("RPCServer.State", [{}]);
  if (result && "State" in result && result.State) {
    return result.State;
  }
  return result as DlvDebuggerState;
}
```

#### `RPCServer.ListFunctions` 的特殊处理

```typescript
// 返回可能是直接数组或封装对象
const result = await rpc.call<{ Funcs: string[] } | string[]>("RPCServer.ListFunctions", [{ filter }]);
if (Array.isArray(result)) return result;
return result.Funcs || [];
```

### DlvClient 关键实现细节

#### 构造函数

```typescript
constructor(config: DebugConfig, loadConfig?: DlvLoadConfig)
// 内部创建 DlvRpcClient 实例
```

#### Goroutine → ThreadInfo 转换

```typescript
// goroutineToThreadInfo 方法中的转换
// goroutine.threadId > 0 → "running" 状态
// goroutine.systemStack → isDaemon
```

#### StackFrame 转换

```typescript
// stackFrameToStackFrame: location = `${f.file}:${f.line}`
// systemStack → isNative
```

#### Variable 转换

```typescript
// dlvVariableToVariable: 使用 variableApi.parseVariableValue(v) 获取值
// 使用 variableApi.isPrimitive(v) 判断基本类型
// 使用 variableApi.isNil(v) 判断 null
```

#### eval 实现

```typescript
async eval(expression: string, _threadId: string, _frameIndex: number, _options?: EvalOptions): Promise<EvalResult> {
  const result = await variableApi.evalExpr(this.rpc, expression);
  return { value: result.value, type: result.type };
}
```

### goroutine 相关 API

注意 `normalizeGoroutinesResult` 函数处理大小写字段兼容：

```typescript
// 关键：?? 运算符不会保留 null 值
// 错误写法：result["GroupBy"] ?? result["groupBy"]
// 正确写法：result["GroupBy"] ?? result["groupBy"] ?? null
```

### 断点管理

DlvClient 内部维护 `breakpointMap: Map<string, DlvBreakpoint>` 跟踪断点。断点 ID 格式为 `dlv_bp_${bp.id}`。

### API 函数参考

#### debugger.ts
| 函数 | RPC 调用 | 参数 |
|------|----------|------|
| getVersion | RPCServer.Version | `[]` |
| getState | RPCServer.State | `[{}]` |
| getStateWithNext | RPCServer.State | `[{ Next: true }]` |
| command | RPCServer.Command | `[{ name, goroutineID?, expr? }]` |
| continueExecution | RPCServer.Command | `[{ name: "continue" }]` |
| halt | RPCServer.Command | `[{ name: "halt" }]` |
| detach | RPCServer.Detach | `[{ kill }]` |

#### stack.ts
| 函数 | RPC 调用 | 返回 |
|------|----------|------|
| stacktrace | RPCServer.Stacktrace | `result.Frames` |
| stacktraceGoroutine | RPCServer.Stacktrace | `result.Frames` |
| stacktraceFull | RPCServer.Stacktrace (full:true) | `result.Frames` |
| stacktraceWithDefers | RPCServer.Stacktrace (defers:true) | `result.Frames` |
| ancestorStacktrace | RPCServer.Ancestors | `result.Frames` |
| frameUp | RPCServer.Stacktrace | `{ frame, index }` |
| frameDown | RPCServer.Stacktrace | `{ frame, index }` |
| setFrame | RPCServer.Frame | `DlvDebuggerState` |

#### breakpoint.ts
| 函数 | RPC 调用 | 返回 |
|------|----------|------|
| listBreakpoints | RPCServer.ListBreakpoints | `result.Breakpoints` |
| createBreakpoint | RPCServer.CreateBreakpoint | 直接 DlvBreakpoint |
| clearBreakpoint | RPCServer.ClearBreakpoint | void |
| amendBreakpoint | RPCServer.AmendBreakpoint | DlvBreakpoint |

#### variable.ts
| 函数 | RPC 调用 | 返回 |
|------|----------|------|
| listLocalVars | RPCServer.ListLocalVars | `result.Variables` |
| listFunctionArgs | RPCServer.ListFunctionArgs | `result.Args` |
| listPackageVars | RPCServer.ListPackageVars | `result.Variables` |
| listPackageConstants | RPCServer.ListPackageConstants | `result.Variables` |
| evalExpr | RPCServer.Eval | `result.Variable` (包含 value, type, children) |
| setVar | RPCServer.Set | void |

#### info.ts
| 函数 | RPC 调用 | 返回 |
|------|----------|------|
| listFunctions | RPCServer.ListFunctions | `result.Funcs` 或直接数组 |
| listPackages | RPCServer.ListPackages | `result.Packages` |
| listSources | RPCServer.ListSources | `result.Sources` |
| listTypes | RPCServer.ListTypes | `result.Types` |
| listLibraries | RPCServer.ListDynamicLibraries | `result.Libraries` |

### DlvClient 方法映射

| DlvClient 方法 | 内部 API 调用 | 说明 |
|----------------|---------------|------|
| threads() | goroutineApi.getAllGoroutines + debuggerApi.getState | Go 使用 goroutine 而非线程 |
| stack(threadId) | stackApi.stacktraceGoroutine | 解析 goroutine ID |
| locals() | variableApi.listLocalVars | 创建 eval scope |
| setBreakpoint() | breakpointApi.createBreakpointAtLocation 或 createBreakpointAtFunction | 支持 file:line 或 function |
| eval() | variableApi.evalExpr | 传递完整表达式 |

## LLDB 协议指南

### 概述

LLDB 协议通过 Python 桥接（`lldb_bridge.py`）与 LLDB 调试器通信。客户端使用 `LLDBBridge` 与 Python 后端交互。协议实现位于 `src/protocol/lldb/`。

### 文件结构

```
lldb/
├── index.ts         # 导出
├── client.ts        # LLDBClient - 实现 DebugProtocol + ExtendedDebugProtocol
├── bridge.ts        # LLDBBridge - Python 桥接通信
├── protocol.ts      # 协议序列化
├── types.ts         # LLDBConfig, LLDBThreadInfo, LLDBVariable 等类型
├── env.ts           # 环境配置
└── scripts/         # Python 桥接脚本
    ├── lldb_bridge.py      # 主桥接脚本
    ├── handlers/            # 各功能处理器
    │   ├── __init__.py
    │   ├── batch.py
    │   ├── breakpoint.py
    │   ├── connection.py
    │   ├── event.py
    │   ├── execution.py
    │   ├── expression.py
    │   ├── io.py
    │   ├── metadata.py
    │   ├── module.py
    │   ├── process_info.py
    │   ├── register.py
    │   ├── selection.py
    │   ├── stack.py
    │   ├── target_info.py
    │   ├── thread.py
    │   ├── type.py
    │   └── variable.py
    └── utils/
        ├── __init__.py
        ├── converters.py
        └── errors.py
```

### LLDBBridge 通信模式

`LLDBBridge` 通过子进程与 Python 脚本通信：

```typescript
const result = await this.bridge.call<T>("methodName", params);
```

### eval 关键参数结构（易错点）

LLDBClient 的 `eval` 方法调用桥接方式如下（`client.ts:758-782`）：

```typescript
async eval(
  expression: string,
  threadId: string,
  frameIndex: number,
  options?: EvalOptions,
): Promise<EvalResult> {
  const lldbOptions: LLDBEvalOptions = {
    timeout: options?.timeout,
    unwindOnError: options?.unwindOnError,
    ignoreBreakpoints: options?.ignoreBreakpoints,
  };

  const result = await this.bridge.call<{ value: unknown; type: string; error?: string }>("eval", {
    expression,
    threadId,       // ⚠️ string 类型，不是 number
    frameIndex,
    options: lldbOptions,  // ⚠️ 包装在 options 对象中
  });

  return {
    value: result.value,
    type: result.type,
    error: result.error,
  };
}
```

#### 测试中的对应 mock 结构

```typescript
// 正确
expect(mockBridge.call).toHaveBeenLastCalledWith("eval", {
  expression: "some_expr",
  threadId: "1",               // string!
  frameIndex: 0,
  options: {                   // 包装对象
    timeout: 5000,
    unwindOnError: undefined,
    ignoreBreakpoints: undefined,
  },
});
```

### LLDB 配置

`LLDBClient` 需要额外的配置字段：

```typescript
interface LLDBConfig {
  protocol: "lldb";
  target: string;       // 必填 - 目标可执行文件路径
  coreFile?: string;    // 核心转储文件
  pythonPath?: string;  // Python 路径
  attachPid?: number;   // 附加到进程 PID
  waitFor?: boolean;    // 等待进程启动
  timeout: number;
  launchArgs?: string[];
  env?: Record<string, string>;
  workingDir?: string;
  stopAtEntry?: boolean;
}
```

#### 构造函数验证顺序

```typescript
constructor(config: DebugConfig) {
  // 1. 先检查 extraConfig["target"] — 没有 target 抛 "LLDB requires 'target' configuration"
  // 2. 再验证 DebugConfigSchema
  // 3. 在 validateLLDBConfig 中检查 protocol === "lldb"
  // 4. 再次检查 target
}
```

测试构造函数错误时需要注意：
- 没有 `target` 会先抛出 "LLDB requires 'target' configuration"
- 有 `target` 但 protocol 错误会抛出 "Expected protocol 'lldb'"

### 方法映射

| LLDBClient 方法 | bridge.call 方法 | 备注 |
|-----------------|------------------|------|
| connect() | "connect" + "launch" | 先启动桥接，再连接目标 |
| close() | - | 停止桥接 |
| threads() | "threads" | 返回 LLDBThreadInfo[] |
| stack() | "stack" | threadId 转为 number |
| locals() | "locals" | threadId 转为 number |
| setBreakpoint() | "setBreakpoint" | 支持 location/address/regex |
| eval() | "eval" | 核心 — 注意参数结构 |
| registers() | "registers" | 扩展方法 |
| getTypeInfo() | "getTypeInfo" | 完整类型信息 |

### supportedLanguages

```typescript
supportedLanguages(): string[] {
  return ["c", "cpp", "objc", "swift", "rust"];
}
```

### 扩展功能

LLDB 是功能最完整的协议实现，支持所有 ExtendedDebugProtocol 功能：

- `eval` ✅
- `enableBreakpoint`/`disableBreakpoint` ✅
- `getBreakpointInfo` ✅
- `getTypeInfo` ✅（含 fields, templateArgs, enumValues）
- `getSymbol` ✅
- `getTargetMetadata` ✅
- `getThreadBatchInfo` ✅

### 测试注意事项

- 单元测试使用 `vi.fn()` mock `LLDBBridge`
- `bridge.call` 的 mock 需要匹配实际调用参数
- 构造函数测试需要提供 `target` 字段避免早期失败
- `toHaveBeenLastCalledWith` 优先于 `toHaveBeenCalledWith`（避免历史调用干扰）

## DAP 家族协议指南

除 JDWP、Delve、LLDB 之外，协议层还包括通用 DAP 基类、Python 与 JavaScript 专有协议，以及直连适配器协议。注册集中在 `src/protocol/index.ts`，各实现只依赖 `types/` 与自身传输，不依赖 `perf`、`cli` 或 `daemon`。

### 通用 DAP 基类

`src/protocol/dap/` 提供抽象基类，一次实现调试协议与扩展协议接口，功能按模块拆分：断点、执行、求值、检查、元数据、会话、事件、扩展、辅助与传输。各具体 DAP 协议继承该基类，只需填充建连与适配差异。

### Python 调试

`src/protocol/py-debug/` 连接 debugpy TCP 适配器，以附加为主，daemon 可托管拉起。附加配置支持透传，目标机需先安装调试模块并监听。使用前确认目标环境满足语言前置条件，见 `docs/tests/language-prerequisites.md`。

### JavaScript 调试

`src/protocol/js-debug/` 直连 Node 检查器的 CDP 端口，不需要外部适配器。daemon 拉起目标时附加检查参数，拉起会话在附着时暂停，附加会话连接后不暂停。CDP 客户端复用 `src/cdp/` 的共享传输，该传输同时供性能域使用。

### 直连适配器协议

dotnet、ruby、php 注册为实验性协议（`maturity: "experimental"`，CLI 建立会话时输出提示）。连接方式：先手动启动适配器再做无拉起附加，或提供自定义拉起命令与透传配置对象，或在 `DebugConfig` 上传 `adapterHosting` 由客户端托管拉起适配器。托管支持 `probe: false` 供单连接适配器（如 netcoredbg `--server`）跳过带外 TCP 端口探测（探测连接会占用其唯一连接槽），此时端口就绪由客户端传输连接轮询重试（直至 `waitFor`）确立；`env` 支持注入 `DOTNET_ROOT`/`LD_LIBRARY_PATH` 等供 netcoredbg 3.1.x 加载主机 runtime 共享库。daemon 对这三种协议接受带合法 `adapterHosting` 的托管会话：托管拉起发生在 daemon 进程内的 DAP 建连路径上，daemon 自身不启动目标进程（`buildLaunchSpec` 返回 null）。三个协议均提供 `launchConfig` Zod 校验与运行时版本探测（`getDotnetVersion`/`getRubyVersion`/`getPhpVersion`）。远端一律先做端口转发再以回环地址附加；适配器托管仅支持本地进程。

### 远端与路径

远端连接均为明文传输，仅可在可信网络使用。源码展示与断点下发涉及远端与本地路径换算，映射语义见 `docs/guides/deployment.md`。
