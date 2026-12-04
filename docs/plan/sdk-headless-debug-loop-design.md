# SDK 无头调试闭环设计方案（AI Agent / CI）

> 实施状态：P0 已完成（2026-12-04）；P1/P2 已完成（2026-12-04）。P1/P2 的细化设计与实现方案见 `sdk-headless-debug-loop-p1-p2-design.md`。

## 1. 背景

`cli-debugger` 的 SDK 已经具备连接、断点、执行控制、栈/线程、变量、表达式求值、事件订阅、断言、格式化与性能分析能力，适合在**已有调试端点**上做脚本化调试。

但面向 AI Agent / CI 的无头调试闭环，还存在五个关键断点：

1. SDK 默认只连接调试端点，不能自主启动被调试程序。
2. 没有“等待下一次停止”的原子 API，只能自行拼装事件监听与超时。
3. 程序 stdout/stderr 与适配器输出没有统一的采集接口，`AutoContext.output` 也从未填充。
4. 变量只能看到一层，`inspect({ depth })` 参数未生效，协议层的 `fields`/`expandVariable` 未暴露。
5. 断点缺少命中次数（hitCount），循环内第 N 次命中无法表达。

本方案把 SDK 从“调试操作集合”升级为“可编排的调试闭环”，分阶段落地。**本阶段只实现 P0**，P1/P2 留待后续。

---

## 2. 目标与非目标

### 2.1 目标

让 AI Agent / CI 可以用一段脚本完成：

```ts
const dbg = await Debugger.launch({
  program: "app.py",
  args: ["--input", "data.json"],
});

const bp = await dbg.breakpoint("app.py:42", { condition: "i > 5", hitCount: 1 });
const stop = await dbg.waitForStop({ timeout: 30_000 });

const detail = await dbg.inspect("payload", { depth: 2 });
const output = dbg.drainOutput();

await dbg.terminate();
```

闭环要求：

- **启动/附加**：本地启动、远端连接、PID 附加都有明确入口。
- **等待停止**：一次调用即可等待下一次断点/异常/单步/暂停。
- **可观测**：停止原因、线程、位置、程序输出可获取。
- **可检查**：变量支持递归深度展开。
- **可清理**：SDK 启动的目标可由 SDK 终止，不遗留进程。

### 2.2 非目标（本阶段）

- 不实现反向调试、日志点、数据断点。
- 不重构 daemon 的 awaitStop/output 协议，仅复用现有语义。
- 不改变现有 CLI 行为。
- 不引入新的运行时依赖。
- 不在本阶段实现多会话管理、事件强类型重构、version/capabilities 普通模式暴露。

---

## 3. 能力分层

### P0（本阶段）

| 能力 | 设计 |
|---|---|
| 启动目标 | `Debugger.launch(options)` 复用 daemon `launchTarget`，目标由 SDK 进程托管 |
| 附加目标 | `Debugger.attach(options)` 支持 host/port，PID 附加仅 LLDB |
| 终止目标 | `terminate()` / `disconnect({ terminateTarget: true })` |
| 等待停止 | `waitForStop({ timeout, since })`，默认只等待调用之后的新停止事件 |
| 状态同步 | 停止事件到达时自动更新 SDK 状态与活动线程 |
| 输出采集 | `output()` / `drainOutput()` / `clearOutput()`，覆盖协议 output 事件与目标进程 stdout/stderr |
| 变量递归 | `inspect(name, { depth })`、`fields(objectId)`、`expand(objectId, depth)` |
| 断点命中次数 | `breakpoint(loc, { hitCount })` |

### P1（下一阶段）

- daemon 模式统一 `awaitStop`/`output`，SDK 不依赖本地事件轮询。
- 会话管理：`sessions()`、`switchSession()`、`restart()`、`stop()`。
- 事件契约重构：强类型映射、补齐 exception/pause/step/stopped/terminated。
- 普通模式 `version()` / `capabilities()`。
- `threadState()`、`setField()`、可配置源码上下文行数。
- `continueTo(location)`、异常断点便捷 API。
- `keepSession` 语义统一与 enable/disable 回退。

### P2（后续）

- 日志点、条件命中计数可视化、数据断点。
- 反向调试与时间旅行。
- 多目标编排与并行调试。
- 事件持久化与断点续传。

---

## 4. API 设计

### 4.1 启动与附加

```ts
export interface LaunchOptions {
  protocol?: string;
  program: string;
  args?: string[];
  host?: string;
  port?: number;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
  launchCommand?: string;
  launchConfig?: Record<string, unknown>;
  target?: string;
  [key: string]: unknown;
}

export interface AttachOptions {
  protocol?: string;
  host?: string;
  port?: number;
  timeout?: number;
  pid?: number;
  target?: string;
  [key: string]: unknown;
}

class Debugger {
  static launch(options: LaunchOptions): Promise<Debugger>;
  static attach(options: AttachOptions): Promise<Debugger>;
  async terminate(): Promise<void>;
}
```

行为约定：

- `launch` 未指定 `protocol` 时按 `program` 扩展名自动检测；无法检测则立即报错。
- 默认端口按协议：jdwp 5005、dlv 2345、lldb 12345、py-debug 5678、js-debug 9229。
- `launch` 会先启动目标/适配器并等待调试端点就绪，再连接；连接失败会回收目标。
- `launch` 对 LLDB 走 bridge 自身启动，`target` 缺省为 `program`。
- `attach` 使用 `launch: false`；PID 附加仅 LLDB 支持，其他协议必须显式报错，避免静默无效。
- `disconnect()` 默认终止 SDK 托管的目标；`disconnect({ terminateTarget: false })` 可保留目标。
- 非 daemon 模式下 `keepSession` 不再造成连接泄漏：会正常关闭会话。

### 4.2 等待停止

```ts
export interface WaitForStopOptions {
  timeout?: number;
  since?: "new" | "all";
  signal?: AbortSignal;
}

async waitForStop(options?: WaitForStopOptions): Promise<DebugEvent | null>;
```

语义：

- 默认 `since: "new"`：只接受调用之后产生的停止事件。
- `since: "all"`：若已有最近一次停止事件则立即返回，否则等待下一次。
- `timeout` 默认 30000ms；`timeout <= 0` 表示不超时。
- 超时或被 `AbortSignal` 取消时返回 `null`，不抛异常。
- 停止事件类型沿用 daemon：`breakpoint`、`exception`、`step`、`pause`、`stopped`、`thread-stopped`、`thread-suspended`、`terminated`、`vm_death`。

### 4.3 输出采集

```ts
export interface OutputLine {
  text: string;
  stream: "stdout" | "stderr";
  timestamp: Date;
  source: "protocol" | "target";
}

export interface OutputQueryOptions {
  clear?: boolean;
  stream?: "stdout" | "stderr";
  limit?: number;
}

output(options?: OutputQueryOptions): OutputLine[];
drainOutput(): OutputLine[];
clearOutput(): void;
```

实现要点：

- 协议层 output 事件进入统一缓冲。
- `launch` 启动的目标由 SDK 每 100ms 调用 `drainOutput()`，转成 output 事件进入同一缓冲，并标记 `source: "target"`。
- 缓冲区有界（默认 2000 行），避免 CI 长任务内存膨胀。
- 同一行同时由协议与目标进程上报时，按 `stream + text` 在 1 秒窗口内做跨来源去重；同一来源的重复行（例如循环打印）保留。
- `AutoContext.output` 取最近 200 行文本，保证执行类命令返回上下文时能看到输出。

### 4.4 变量递归

```ts
export interface QueryOptions {
  threadId?: string;
  frameIndex?: number;
  depth?: number;
}

export interface VariableDetail extends Variable {
  fields?: Variable[];
  typeInfo?: { name: string; byteSize: number };
  children?: ExpandedVariable[];
}

inspect(name: string, options?: InspectOptions): Promise<VariableDetail | undefined>;
fields(objectId: string): Promise<Variable[]>;
expand(objectId: string, depth?: number): Promise<ExpandedVariable[]>;
```

行为约定：

- `depth` 默认 0，保持原行为（只查类型信息）。
- `depth > 0` 且变量有 `objectId` 时优先调用协议的 `expandVariable`。
- `fields` 直接暴露协议的字段查询；`expand` 在协议不支持时给出明确错误。

### 4.5 断点

```ts
export interface BreakpointOptions {
  condition?: string;
  hitCount?: number;
  type?: "line" | "method-entry" | ...;
}

breakpoint(location: string, options?: BreakpointOptions): Promise<string>;
```

`hitCount` 透传为 `setBreakpoint` 第四个参数。

### 4.6 状态机

```text
disconnected --connect--> paused --continue--> running
running --stop event--> paused
running --terminated--> disconnected
paused --disconnect/terminate--> disconnected
```

约束：

- 停止事件到达时同时把活动线程切到事件线程，避免后续 `locals()` 读取旧线程。
- `state` 事件（DAP continued）切换为 `running`。
- `terminated`/`vm_death` 切换到 `disconnected`。

---

## 5. Launch / Attach 支持矩阵

| 协议 | launch | attach host/port | PID attach | 备注 |
|---|---|---|---|---|
| jdwp | ✅ `java -agentlib:jdwp` | ✅ | ❌ | PID 附加需目标 JVM 已开 JDWP |
| dlv | ✅ `dlv --headless exec` | ✅ | ❌ | PID 附加需先 `dlv attach` 后连接端口 |
| py-debug | ✅ `python -m debugpy` | ✅ | ❌ | 启动前检查 debugpy 是否可用 |
| js-debug | ✅ `node --inspect` | ✅ | ❌ | inspector 端口必须空闲 |
| lldb | ✅ bridge 启动 | ✅ | ✅ | PID 附加仍需 `target`（可执行文件） |

---

## 6. 实现阶段

### 阶段 1：事件、状态与输出（P0）

- `DebuggerEventEmitter` 增加停止序列、最近停止事件、`waitForStop`、`publish`。
- `Debugger` 注册生命周期监听，维护状态与活动线程。
- 新增 `OutputCollector`，接入协议 output 事件与目标输出。
- `AutoContext.output` 填充。

### 阶段 2：变量递归（P0）

- `QueryOptions.depth`、`VariableDetail.children`。
- `query.variable` 按 depth 调用 `expandVariable`。
- `Debugger.inspect` 透传 depth。
- 新增 `Debugger.fields`、`Debugger.expand`。

### 阶段 3：启动与终止（P0）

- 新增 `sdk/launch.ts`：配置规范化与 `launchTarget` 适配。
- `Debugger.launch`、`Debugger.attach`、`Debugger.terminate`。
- 目标输出泵与 `disconnect` 生命周期。

### 阶段 4：断点与交付（P0）

- `BreakpointOptions.hitCount` 并透传。
- SDK 入口导出新增类型。
- 单元测试覆盖 waitForStop、状态同步、输出、变量递归、hitCount、launch 配置、终止。
- 运行 `npm run typecheck` 与 `npm test`。

### 下一阶段（P1）

按第 3 节 P1 清单继续，优先 daemon 统一等待/输出与会话管理。

---

## 7. 测试计划

| 场景 | 断言 |
|---|---|
| waitForStop 等待新事件 | 调用后 publish 停止事件，Promise 返回该事件 |
| waitForStop 超时 | `timeout: 10` 返回 null |
| waitForStop `since: "all"` | 已有停止事件时立即返回 |
| 状态同步 | `continue()` 后 running；publish breakpoint 后 paused，活动线程切换 |
| 输出采集 | publish output 后可 `output()`；`drainOutput()` 后清空 |
| 输出去重 | 目标与协议上报同一行时只保留一条；同来源重复行保留 |
| 变量递归 | `inspect(name, { depth: 2 })` 调用 `expandVariable` 并带 children |
| breakpoint hitCount | `setBreakpoint` 第四参数为 hitCount |
| launch 配置 | `.jar` 自动识别 jdwp；`.py` 识别 py-debug；LLDB target 缺省为 program |
| attach 配置 | `launch: false`；LLDB 无 target 时报错；非 LLDB 使用 pid 时报错 |
| 生命周期 | `terminate()` 调用目标 stop 并关闭会话；非 daemon `keepSession` 正常关闭 |

---

## 8. 兼容性与风险

- 新增字段均为可选，不改变现有调用签名；`disconnect` 仅扩展 options。
- `Debugger.connect` 行为不变，仍只连接调试端点；需要启动目标时使用 `launch`。
- 目标输出泵使用 `unref()`，不阻塞 CI 进程退出。
- 事件轮询与 `waitForStop` 共用同一事件流，不额外消费协议事件，避免竞争。
- LLDB 的 PID 附加必须同时提供 `target`，这是协议客户端现有约束。
- 目标启动依赖本机工具链（java/dlv/python/debugpy/node/lldb），失败时返回明确 `LaunchError`。

---

## 9. 实施进度（2026-12-04）

### 9.1 已完成（P0）

| 阶段 | 状态 | 交付 |
|---|---|---|
| 阶段 1：事件、状态与输出 | ✅ | `waitForStop`、停止事件序列、状态同步、`OutputCollector`、`AutoContext.output` |
| 阶段 2：变量递归 | ✅ | `inspect({ depth })` 生效、`fields()`、`expand()`、`VariableDetail.children` |
| 阶段 3：启动与终止 | ✅ | `Debugger.launch`、`Debugger.attach`、`Debugger.terminate`、目标输出泵 |
| 阶段 4：断点与交付 | ✅ | `hitCount` 透传、SDK 类型导出、单元测试、真实冒烟验证 |

附带修复：

- 非 daemon 模式 `disconnect({ keepSession: true })` 不再泄漏连接。
- js-debug 的 `Runtime.consoleAPICalled` 与 `Log.entryAdded` 跨域重复输出去重。
- 目标与协议重复上报的同一行按 `stream + text` 在 1 秒窗口内跨来源去重。

### 9.2 验证结果

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit` | 通过 |
| `npm run lint` | 通过 |
| `npx vitest run src/sdk src/protocol/js-debug` | 213 passed |
| `npm test`（全量） | 1302 passed，2 failed（`src/perf/jmx` 需要本机 JMX 服务，连接 `127.0.0.1` 被拒绝；改动前基线同样失败） |
| 真实闭环冒烟 | 通过：`Debugger.launch(js-debug)` → 输出采集 → `waitForStop`（`pause`）→ `terminate`，无残留目标进程 |

### 9.3 变更文件

新增：

- `src/sdk/launch.ts`：launch/attach 配置规范化与目标启动适配。
- `src/sdk/output.ts`：有界输出缓冲与跨来源去重。
- `src/sdk/__tests__/headless.test.ts`：无头闭环单元测试。

修改：

- `src/sdk/debugger.ts`：launch/attach/terminate、waitForStop、output、递归变量、hitCount、状态同步。
- `src/sdk/events.ts`：停止序列、等待器、`publish`、生命周期回调。
- `src/sdk/query/index.ts`：`depth` 与 `children`。
- `src/sdk/index.ts`：新增类型导出。
- `src/types/debug.ts`：output 事件的 `stream`/`source` 可选字段。
- `src/protocol/js-debug/cdp-client.ts`：CDP 日志域去重。
- `src/protocol/js-debug/__tests__/client.test.ts`：CDP 去重测试。
- `README.md`：项目状态与无头闭环用法。
- 本设计文档。

### 9.4 P1/P2 已完成（2026-12-04）

P1：

- daemon 模式 `waitForStop()` 走 `daemon.awaitStop`（服务器端持久游标），不再本地拼装等待。
- `sessions()` / `switchSession()` / `restart()` / `stop()`。
- 事件契约强类型：`StopEvent` / `TerminatedEvent`，`SdkEventMap` 补齐 exception/pause/step/stopped/terminated。
- 普通模式 `version()` / `protocolCapabilities()`（别名 `getCapabilities()`）。
- `threadState()` / `setField()` / 可配置 `sourceContextLines`。
- `continueTo(location)` 与 `breakOnException()`。
- `Debugger.launch({ daemon: true })` daemon 托管模式。
- enable/disable 缺省回退到 `SessionManager` 模拟实现。

P2：

- 日志点 `addLogpoint()` / `removeLogpoint()` / `formatLogpointMessage()`。
- 命中计数可视化 `breakpointHitCounts()`。
- 数据断点 `dataBreakpoint()`。
- 断点续传 `exportBreakpoints()` / `importBreakpoints()`。
- 事件持久化读取 `replayEvents()`。
- 多目标编排 `DebuggerGroup`。
- 反向调试占位：`supportsReverseDebugging()` / `reverseContinue()` / `stepBack()`（底层未支持，显式报错）。

详见 `sdk-headless-debug-loop-p1-p2-design.md`。

### 9.5 已知约束

- PID attach 仅 LLDB 支持；其他协议需先手动启动调试器后通过 host/port 连接。
- 普通 `Debugger.connect()` 仍只连接已有调试端点；需要 SDK 启动目标时使用 `launch`。
- 全量测试中的 2 个 JMX 失败属于环境依赖，不是本次回归。