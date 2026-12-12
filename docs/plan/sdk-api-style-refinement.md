# SDK API 风格改进设计方案

状态：**Phase 1 已实施**（2026-12-11）；Phase 2 为规划项，涉及破坏性变更，需在 major 版本中处理。

关联分析：SDK 公共 API 全面盘点（`Debugger` / `PerfClient` / query/assert/format/config / protocol 层 / Python 客户端）发现的风格问题，按 A–K 编号记录于本文档末尾附录。

## 一、背景与设计取向

当前 SDK 的主导风格是「async 门面 + 工厂函数 + typed EventEmitter + Zod 校验 + 结构化异常」。本次改进不改框架，只做**收敛与对齐**，参考项目及取舍如下：

| 参考项目 | 借鉴点 | 应用位置 |
| --- | --- | --- |
| Playwright | 轮询断言的错误消息三段式（期望/实际/重试时长）；options 对象 + 文档化默认值；断言模块风格 | assert 模块（已对齐，保持） |
| TC39 Disposable（TypeScript `using`） | `Symbol.asyncDispose` 统一生命周期出口 | `Debugger` |
| VS Code Debug Adapter Protocol | 事件类型封闭 union / discriminated event | `SdkEventMap` 补齐 |
| Node.js 核心 API 约定 | `xxxMs` 后缀毫秒参数、`AbortSignal` 贯通 | `WatchOptions`、Python `connect_timeout_ms` |
| CDP typed clients（puppeteer `ProtocolProxyApi`） | 字符串分发的能力名字面量 union + 字符串逃生舱 | `PerfClient.run()` |
| debugpy | 跨语言客户端 parity 纪律 | Python `set_breakpoint` 参数对齐 |

原则：

1. **不破坏现有用户代码**：新增优先，旧形态标 `@deprecated` 而非移除；错误类型替换保持 message 不变。
2. **一个能力一个入口**：新增键/方法与旧键/方法并存时，文档明确首选项。
3. **代码一律英文**（AGENTS.md 约定），文档用中文。

## 二、Phase 1（本轮实施）

### 1. 文档与示例修正（零成本项）

| 问题 | 修正 | 位置 |
| --- | --- | --- |
| 类 JSDoc 宣称 "Chainable API: `Debugger.connect().breakpoint().continue()`" 与实际不符（`breakpoint()` 返回 `Promise<string>`） | 改为准确描述：async 命令 + 少量同步链式方法（`on/off/once/useThread/useFrame/setSourceContextLines`） | `src/sdk/debugger.ts` 类注释 |
| 官方示例 `advanced-watch.ts` 回调写成 `(oldVal, newVal)`，与实际 `(newValue, oldValue)` 相反 | 修正顺序，并改用 `intervalMs/timeoutMs` 展示新 API | `examples/advanced-watch.ts` |
| JSDoc 示例 import 路径 `cli-debugger/assert`、`cli-debugger/format` 不在 exports 中 | 改为 `cli-debugger/sdk/assert`、`cli-debugger/sdk/format` | `src/sdk/assert/index.ts`、`src/sdk/format/index.ts` |
| `docs/lldb/usage.md` 仍演示已删除的 `DebugDSL` | 改为 `Debugger.launch` 用法 | `docs/lldb/usage.md` |

### 2. 错误收敛：消灭公共导出面的裸 `Error`

AGENTS.md 要求使用 `src/protocol/errors.ts` 的错误工厂，但以下位置抛裸 `Error`，导致 daemon IPC / 结构化日志丢失分类：

| 位置 | 原 | 现 |
| --- | --- | --- |
| `src/sdk/query/index.ts`（`requireClient` / `resolveThreadId`） | `throw new Error("No active debug session" / "No threads available")` | `commandError(ErrorCodes.ResourceNotFound, …)` |
| `src/sdk/launch.ts`（7 处校验） | 裸 `Error` | `inputError(ErrorCodes.InvalidInput, …)` |
| `src/perf/watch.ts`（`normalizeWatchSignals`） | 裸 `Error` | `new PerfError(PerfErrorCode.InvalidInput, …)`（perf 域按约定用 `PerfError`） |

所有错误 message 保持不变，现有测试（message 子串匹配）不受影响。

### 3. 事件类型覆盖补齐

`dispatch()` 运行时会 `emit(raw.type, raw)` 与 `emit("*", raw)`，但 `SdkEventMap` 缺少 `*`、`vm_death`、`exited` 三个键，订阅只能落入 `event: string` 兜底重载，类型安全失效。补齐三键：

- `"*": (event: DebugEvent) => void`（通配）
- `"vm_death": (event: TerminatedEvent) => void`（JDWP VM_DEATH）
- `"exited": (event: TerminatedEvent) => void`（目标进程退出）

### 4. 超时参数 `xxxMs` 收敛

现状：`WatchOptions.interval/timeout`（裸名 ms）与 perf 域 `intervalMs/durationMs` 两套并存。收敛目标：**全 SDK 毫秒参数一律 `xxxMs` 后缀**。

- `WatchOptions` 新增 `intervalMs` / `timeoutMs`，旧键标 `@deprecated` 继续支持（优先级：`intervalMs` > `interval` > 默认值）。
- 本轮不改 `WaitForStopOptions.timeout` 等其余裸名键（Phase 2 统一），避免一次改动面过大。
- Python 客户端 `DaemonClient.connect(connect_timeout=5.0)` 单位为**秒**，与同签名 `request_timeout_ms`（毫秒）冲突：新增 `connect_timeout_ms`（默认 5000），同时给出时优先生效；旧参数标 deprecated 并在 docstring 注明单位。

### 5. PerfClient 事件订阅对称化

`Debugger` 提供 `on/off/once` 转发方法，`PerfClient` 只暴露 `readonly events` 属性，两个门面习惯不一致。为 `PerfClient` 补 `on/off/once`（转发到 `events`，返回 `this`），`events` 属性保留为逃生舱。

### 6. `PerfCapabilityName` 能力名字面量类型

`perf.run("cpu.stat", …)` 的能力名是纯 `string`，无补全、易拼错（只能靠运行时 `suggest()`）。引入：

```ts
export type PerfCapabilityName = "cpu.profile" | … | "push.continuous";  // 68 项，镜像 PERF_CAPABILITIES
run(capabilityName: PerfCapabilityName | (string & {}), target?, options?): Promise<unknown>
```

- 编辑器对已知能力名自动补全；`(string & {})` 保证任意字符串仍合法（能力目录运行时可扩展，union 漂移不会产生编译错误）。
- 返回类型保持 `Promise<unknown>`（各能力结果类型异构，强类型组合方法 `cpuProfile()` 等已覆盖高频场景）。
- 维护约定：`src/perf/catalog/entries.ts` 新增能力时同步扩充 `PerfCapabilityName`（union 首行注释已注明）。

### 7. `Symbol.asyncDispose` 生命周期

`Debugger` 的结束方式是 `disconnect`/`terminate` 二选一，缺少与 `AbortSignal`/`using` 配套的标准出口。实现 TC39 explicit resource management：

```ts
class Debugger {
  async [Symbol.asyncDispose](): Promise<void>  // = terminate()，确保 SDK 托管目标进程被回收
}
```

`tsconfig.json` lib 追加 `ESNext.Disposable`。用法：`await using dbg = await Debugger.launch({...})`（TS 5.2+ explicit resource management）。

### 8. Python 客户端收敛（parity）

- `set_breakpoint(location, condition)` 只有 2 参，TS 侧 `setBreakpoint(location, condition?, type?, hitCount?)` 4 参。补 `bp_type` / `hit_count` 位置参数；尾部未提供的参数按既有约定省略（不发 `None`）。`hit_count` 给出而 `bp_type` 未给出时以 `"line"` 兜底（与 TS `BreakpointOptions.type` 默认一致），避免中间 `None` 破坏位置参数。
- `connect_timeout_ms` 见第 4 节。
- 更新/新增 `clients/python/tests/test_client.py` 用例。

### 9. 错误文档同步

`docs/guides/errors.md` 增加「SDK 层错误来源」小节，登记本轮错误类型替换的结果，保持「错误码常量与本手册表格一一对应」的维护约定。

## 三、Phase 2：后续规划（破坏性，需 major 版本）

以下项在 Phase 1 中保持现状，仅为记录设计意图，防止方向漂移：

1. **断点/日志点 handle 化**（JDI EventRequest 模式）：`breakpoint()` 返回 `string` id → 返回 `BreakpointHandle`（`enable/disable/update/remove` 挂在 handle 上）；`WatchHandle.cancel()`（同步）与 `LogpointHandle.cancel()`（异步）语义统一。
2. **别名退役**：`getCapabilities`↔`protocolCapabilities`、`args`↔`launchArgs`、`limit`↔`maxRows`、`dbg.perf`↔`dbg.perfAsync()`、`renderMarkdown`↔`format.markdown`、`cancel()`↔`unwatch()/removeLogpoint()`、perf query 函数双入口——各保留一个，另一个标 `@deprecated` 并给出移除版本。
3. **裸名 timeout 全量替换**：`WaitForStopOptions.timeout`、`AssertOptions.timeout`、`ContinueToOptions.timeout`、`DebugConfig.timeout` 等 → `timeoutMs`，并统一默认值常量（现 5000/30000/60000 漂移）。
4. **位置参数 → options 对象**：`getSymbol(4 可选位置参数)`、`getTypeInfo(布尔位置参数)`、`locals(threadId?, frameIndex?)`、daemon `awaitStop(5 位置参数)`。
5. **`DebugEvent.type` 收紧**：宽 `string` → discriminated union，事件名统一 camelCase（现 `vm_death` snake_case 与 JDWP 命名耦合）。
6. **错误码形态收敛**：`APIError` 数字码 / `PerfError.perf.*` / `DaemonError` 裸字符串三种形态 → 统一字符串 `code`（`ERR_*` 风格），数字码降为内部映射。
7. **`LaunchOptions`/`AttachOptions` 索引签名收紧**：移除 `[key: string]: unknown`，协议透传字段改显式声明 + `Zod passthrough`。
8. **Python 门面 parity**：Python 侧目前只有薄 IPC 客户端，无 `Debugger` 门面；建立 parity 测试矩阵（方法名映射 + 能力缺口清单）。

## 四、兼容性说明

- 所有被替换的裸 `Error` 的 message 原样保留；`instanceof APIError`/`PerfError` 判断新增生效，依赖 message 正则的调用方不受影响。
- `WatchOptions` 旧键 `interval/timeout` 行为不变；显式 `intervalMs/timeoutMs` 优先。
- `DaemonClient.connect` 的 `connect_timeout` 参数保留且默认 5.0（秒）；仅当 `connect_timeout_ms` 显式给出时覆盖。
- `PerfClient.run` 的参数类型收窄为 `PerfCapabilityName | (string & {})`，任意字符串仍可编译通过；JS 调用方零影响。
- `Symbol.asyncDispose` 为纯新增。

## 五、验证

- `npm run typecheck`、`npm run lint`、`npm test`（vitest 单测）
- Python：`python -m unittest discover`（`clients/python/tests`）

## 附录：问题编号对照

A 构造模式三分天下｜B 链式 API 文档失实｜C handle 不对称/双取消通道｜D 别名与双命名｜E 字符串类型分发｜F 事件 API 不一致与类型缺口｜G 命名风格混用｜H timeout 单位与默认值漂移｜I 位置参数与 options 摇摆｜J 错误处理分歧（裸 Error 违反自家规范）｜K 示例/文档错误（回调顺序、import 路径、DebugDSL 残留）。Phase 1 处理 B/J/K 全部、E/F/H 的低成本部分；A/C/D/I 的破坏性部分归入 Phase 2。
