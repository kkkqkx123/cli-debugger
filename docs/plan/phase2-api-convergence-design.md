# Phase 2 API 收敛细化设计

状态：**Batch 1（1a/1b/1c/1d）+ Batch 2 已实施**（2026-12-12）；Batch 3 留待 major 版本；Track P 8a 已交付。
执行修订：P2-6a 的 `APIError` 字符串码采用新增 `errorCode` 形态落地（`code: string` + `numericCode: number @deprecated`），未直接切换 `code` 语义——数字码被全仓 261 处工厂调用点绑定，直接切换风险与收益不成比例；`DaemonError` 的 `daemon.*` 前缀化因涉及 TS/Python/CLI 12+ 处匹配点与 server `CommandError` 体系，移至 Batch 3 与错误码全链路统一一起做。
上游规划：`docs/plan/sdk-api-style-refinement.md` 第三节（Phase 2 第 1–8 项）；本文件将其细化为可执行的修改方案。
本轮设计基于 main 分支代码盘点（含 `sdk-gap-fill-implementation.md` 交付后的状态）。

## 〇、总体策略

1. **三段式迁移**：每项变更按「无破坏新增 → `@deprecated` 标注 → major 版本移除」推进；0.x 阶段（当前 `0.1.0`）的 deprecation 周期压缩为：N 个 minor 标注，下一个 major 移除。
2. **批次划分原则**：纯新增/类型收紧先行（Batch 1，可在 minor 内完成），别名与双通道退役次之（Batch 2，标注 deprecation），真正改变返回类型/移除旧键的放 major（Batch 3）。Python 门面独立 track 不阻塞其他批次。
3. **文档同步义务**（AGENTS.md 约定）：每批落地时同步 `docs/guides/errors.md`、`docs/guides/deployment.md`、`README.md`、`skills/cli-debugger-sdk/`、`examples/`。
4. **验收基线**：`npm run typecheck` + `npm run lint` + `npm test` + `npm run test:e2e` + `npm run test:daemon-e2e`；Python `python -m unittest discover`。

批次与 Phase 2 条目映射：

| 批次 | 条目 | 性质 | 版本要求 |
| --- | --- | --- | --- |
| Batch 1a | P2-4 位置参数 → options | 双轨重载，无破坏 | minor |
| Batch 1b | P2-3 timeoutMs 双键 | 双轨键 + 常量统一 | minor |
| Batch 1c | P2-5 DebugEvent.type 收紧 + camelCase | 类型收紧（编译期破坏） | minor（0.x） |
| Batch 1d | P2-6a 错误码字符串化 | 纯新增字段 | minor |
| Batch 2 | P2-2 别名退役、P2-1 双取消通道退役 | `@deprecated` 标注 | minor |
| Batch 3 | P2-1 handle 化、P2-2/P2-3 旧形态移除、P2-6b 数字码收敛、P2-7 索引签名收紧 | 破坏性切换 | major |
| Track P | P2-8 Python 门面 parity | 纯新增 | minor |

---

## 一、Batch 1a：位置参数 → options 对象（P2-4）

### 现状

| API | 现签名 | 位置 |
| --- | --- | --- |
| `Debugger.getSymbol` | `(threadId?, frameIndex?, symbolName?, fuzzyMatch?)` | `src/sdk/debugger.ts:1580` |
| `Debugger.getTypeInfo` | `(typeName, includeFields?, includeTemplateArgs?)` | `src/sdk/debugger.ts:1562` |
| `Debugger.locals` | `(threadId?, frameIndex?)` | `src/sdk/debugger.ts:1484` |
| `DaemonClient.awaitStop` | `(timeoutMs=30000, sessionId?, afterSeq?, mode?, signal?)` — 5 个位置参数 | `src/daemon/client.ts:201` |

Python `await_stop` 已使用带默认值参数且调用方习惯 keyword，无需变更（PARITY.md 已登记）。

### 设计

SDK/daemon 门面层改 options 对象，协议层 `ExtendedDebugProtocol` 的 `getSymbol`/`getTypeInfo` **保持位置参数**（协议层定位为高级逃生舱，避免 5 个协议实现连锁改动）：

```ts
// src/sdk/debugger.ts — 新类型
export interface SymbolQueryOptions {
  threadId?: string;
  frameIndex?: number;
  symbolName?: string;
  fuzzyMatch?: boolean;
}
export interface TypeInfoOptions {
  includeFields?: boolean;
  includeTemplateArgs?: boolean;
}
export interface LocalsOptions {
  threadId?: string;
  frameIndex?: number;
}

async getSymbol(options?: SymbolQueryOptions): Promise<SymbolInfo>;
async getTypeInfo(typeName: string, options?: TypeInfoOptions): Promise<TypeInfo>;
async locals(options?: LocalsOptions): Promise<Variable[]>;
```

```ts
// src/daemon/client.ts — 新类型
export interface AwaitStopOptions {
  timeoutMs?: number;      // default 30000 (引用 Batch 1b 常量)
  sessionId?: string;
  afterSeq?: number;
  mode?: AwaitMode;
  signal?: AbortSignal;
}
awaitStop(options: AwaitStopOptions = {}): Promise<unknown>;
```

### 迁移

过渡期同时保留旧签名（TS 重载）：

```ts
// 双轨重载（deprecation 期）
async getSymbol(options?: SymbolQueryOptions): Promise<SymbolInfo>;
/** @deprecated Use getSymbol(options) */
async getSymbol(threadId?: string, frameIndex?: number, symbolName?: string, fuzzyMatch?: boolean): Promise<SymbolInfo>;
```

实现层用参数归一化：`typeof args[0] === "object" ? ... : legacy...`（`locals`/`getSymbol` 首参可能是 string（旧）或 object（新），以此区分）。`awaitStop` 同理（首参 number = 旧）。

### 修改文件清单

- `src/sdk/debugger.ts`：3 个方法双轨重载 + 3 个新 options 类型导出（`src/sdk/index.ts` 同步导出）。
- `src/daemon/client.ts`：`awaitStop` 双轨 + `AwaitStopOptions` 导出；`src/daemon/index.ts` 导出类型。
- 调用方更新（内部直接切新形态，旧形态只为外部用户保留）：`src/cli/commands/`（await/inspection 命令）、`src/sdk/debugger.ts` 内部转发点。
- 测试：`src/sdk/__tests__/inspection.test.ts` 增 options 形态用例；`tests/daemon-e2e/lifecycle.test.ts` 增 awaitStop options 用例。
- `skills/cli-debugger-sdk/references/api-overview.md` 登记新形态为首选。

---

## 二、Batch 1b：timeoutMs 统一（P2-3）

### 现状（默认值漂移盘点）

| 键 | 当前名 | 默认值 | 位置 |
| --- | --- | --- | --- |
| 等待停止 | `WaitForStopOptions.timeout` | 30000 | `src/sdk/events.ts:107,234` |
| continueTo 等待 | `ContinueToOptions.timeout` | 30000（继承 waitForStop） | `src/sdk/debugger.ts:141` |
| 断言等待 | `AssertOptions.timeout` | 5000 | `src/sdk/assert/index.ts:26,42` |
| perf 断言 | `PerfAssertOptions.timeout` | 5000 | `src/sdk/perf/assert.ts:13` |
| 连接/命令 | `DebugConfig.timeout` | 30000（connect）/ 60000（daemon launch） | `src/types/config.ts:13,254` |
| launch/attach | `LaunchOptions.timeout` / `AttachOptions.timeout` | — | `src/sdk/launch.ts:34,59` |
| watch | `WatchOptions` | 已有 `intervalMs/timeoutMs`（Phase 1） | `src/sdk/debugger.ts:92` |

### 设计

1. **新增常量模块** `src/sdk/constants.ts`（单一事实来源，Zod schema 与运行时默认值均引用）：

```ts
/** Connection and command timeout (DebugConfig.timeoutMs) */
export const DEFAULT_COMMAND_TIMEOUT_MS = 30000;
/** Managed launch: target process startup takes longer than plain connect */
export const DEFAULT_LAUNCH_TIMEOUT_MS = 60000;
/** Waiting for a stop event (waitForStop/continueTo) */
export const DEFAULT_STOP_WAIT_TIMEOUT_MS = 30000;
/** Single assertion wait (assert/perf assert) */
export const DEFAULT_ASSERT_TIMEOUT_MS = 5000;
```

设计取舍：**不做全局单一值**——60s 的 launch 启动窗口与 5s 的单断言是不同语义，统一数值反而错误；统一的是「同语义一处定义、命名常量引用」。

2. **双轨键规则**（与 Phase 1 `WatchOptions` 相同）：新增 `timeoutMs`，旧键 `timeout` 标 `@deprecated`；优先级 `timeoutMs > timeout > DEFAULT_*_MS`；两侧都给时 `timeoutMs` 赢，不报错（宽容合并，JSDoc 注明）。
3. **配置链**：`DebugConfigSchema` 的 `timeout` 键改名为 `timeoutMs`，保留旧键作为 deprecated 别名（`.debugger.toml` 的 `timeout = 30000` 继续生效）；环境变量 `DEBUGGER_TIMEOUT` 保留 deprecated，新增 `DEBUGGER_TIMEOUT_MS`（优先）。`daemon launch` 的 60000 改用 `DEFAULT_LAUNCH_TIMEOUT_MS`。
4. **Python 无需变更**（已全量 `*_ms`），仅 PARITY.md 登记确认。

### 修改文件清单

- `src/sdk/constants.ts`（新）+ `src/sdk/index.ts` 导出。
- `src/sdk/events.ts`、`src/sdk/assert/index.ts`、`src/sdk/perf/assert.ts`、`src/sdk/debugger.ts`（`ContinueToOptions`/`WaitForStopOptions` 转发归一化）。
- `src/sdk/launch.ts`（`LaunchOptions`/`AttachOptions` 双键）。
- `src/types/config.ts`（schema 双键 + 常量引用 + env 解析）。
- `docs/guides/deployment.md`（DEBUGGER_TIMEOUT_MS 登记）、`docs/README.md` 配置示例。
- 测试：`resolve.test.ts`/`config.test.ts` 增双键优先级用例；`events.test.ts` 增 timeoutMs 用例。

---

## 三、Batch 1c：DebugEvent.type 收紧 + camelCase（P2-5）

### 现状

- `DebugEvent.type: string`（`src/types/debug.ts:50-60`），运行时事件名盘点（`src/sdk/events.ts` `SdkEventMap` + 各协议生成点）：`breakpoint / output / thread / state / error / exception / step / pause / stopped / terminated / vm_death / exited`。`vm_death` 为 snake_case，与 JDWP 原生名耦合（`src/protocol/jdwp/event.ts`）。
- 分发/判断点：`src/sdk/events.ts`（dispatch）、`src/sdk/output.ts`（output 事件识别）、`src/sdk/debugger.ts`（`handleProtocolEvent`/`isLogpointHit`）、`src/daemon/eventBuffer.ts`、`src/cli/`（格式化）。
- Python 客户端透传事件 JSON，不做名称解析（`wait_for_event` 返回原样 dict）——改名对 Python 无逻辑影响，仅文档同步。

### 设计

分两步，控制破坏半径：

**P2-5a（Batch 1c，minor）：type 收紧为字符串字面量 union，名称统一 camelCase**

```ts
// src/types/debug.ts
export type DebugEventType =
  | "breakpoint" | "output" | "thread" | "state" | "error"
  | "exception" | "step" | "pause" | "stopped"
  | "terminated" | "vmDeath" | "exited";

export interface DebugEvent {
  type: DebugEventType;
  ...
}
```

1. 协议层边界统一改名：`src/protocol/jdwp/event.ts` 将 `vm_death` 生成点改为 `vmDeath`（唯一 snake_case 产出点，单点修改）；其余协议已 camelCase。
2. `SdkEventMap` 键 `vm_death` → `vmDeath`（`src/sdk/events.ts`）；dispatch 对 `"vm_death"` 旧名做一次兼容转发：监听旧名的 handler 继续触发并 `console`/JSDoc 标注 deprecated（移除于 major）。实现：dispatch 时若 `raw.type === "vmDeath"` 且存在旧名 handler，则同时 emit 旧名。**只此一处做双名**，其余事件名无历史包袱。
3. 明确不做：`DebugEvent` 整体 discriminated union 化（构造点散布 20+ 文件、`data?: unknown` 结构各异），登记为 P2-5b 后续项，避免一次改动面失控。
4. 0.x 阶段类型收紧直接落地（编译期破坏随 minor 发布），JSDoc 在 `DebugEventType` 注明 union 随能力目录演进可能扩充——消费者对未知 type 仍需 `default` 分支。

### 修改文件清单

- `src/types/debug.ts`（union）、`src/protocol/jdwp/event.ts`（改名）、`src/sdk/events.ts`（Map 键 + 兼容 emit）、`src/sdk/__tests__/events.test.ts`。
- 全仓 `grep '"vm_death"'` 清理（预计：sdk/events.ts、jdwp/event.ts、docs 若干）。
- `skills/cli-debugger-sdk/references/api-overview.md`、`clients/python/PARITY.md` 事件名登记。
- 测试：jdwp 事件单测（`src/protocol/__tests__/`）断言 `vmDeath`；SDK 事件双名兼容用例。

---

## 四、Batch 1d / Batch 3：错误码形态收敛（P2-6）

### 现状（三形态）

| 形态 | code | 位置 |
| --- | --- | --- |
| `APIError` | 数字 `ErrorCodes`（2xxx/3xxx/4xxx/5xxx/6xxx，19 个键） | `src/protocol/errors.ts:15` |
| `PerfError` | `perf.*` 点分字符串（17 个键） | `src/perf/errors.ts:10` |
| `DaemonError` | 裸字符串（`connection_closed`/`timeout`/`protocol_mismatch` 等） | `src/daemon/client.ts:22` |

### 设计

**方向修订说明**：上游记录为 `ERR_*` 风格；本设计修订为**点分命名空间**（`debugger.*` / `perf.*` / `daemon.*`），理由：① `PerfError.perf.*` 已稳定运行且被 `docs/guides/errors.md` 与用户脚本引用，点分可保持其零改动；② 点分与命名空间一一对应，无需全局去重；③ 与 daemon 裸字符串升级为 `daemon.*` 后三者形态完全一致。若坚持 `ERR_*` 则 PerfError 17 键全量迁移，破坏面更大。

**P2-6a（Batch 1d，纯新增）**：`APIError` 增加 `code: string` 字段（数字码降级为内部细节）：

```ts
// src/protocol/errors.ts — 新增映射（数字码为内部事实来源）
const CODE_STRINGS: Record<ErrorCodeValue, string> = {
  [ErrorCodes.ConnectionFailed]: "debugger.connection_failed",
  [ErrorCodes.ResourceNotFound]: "debugger.resource_not_found",
  [ErrorCodes.InvalidInput]: "debugger.invalid_input",
  ...
};
```

- `APIError` 构造时同时携带数字 `code` 与字符串 `errorCode`？——命名决策：**`code` 统一为字符串**，原数字字段重命名 `numericCode` 并标 `@deprecated`。0.x 阶段直接切换 `code` 语义为字符串（检查 `err.code === 3002` 的调用方——`serializeAPIError`/`deserializeAPIError`、CLI `writeCliError`、docs 表）。
- `DaemonError.code` 裸字符串 → `daemon.*` 前缀（`"connection_closed"` → `"daemon.connection_closed"`）；`isAPIError` 判断与 `serializeAPIError` 增加字符串字段，`deserializeAPIError` 兼容两种载荷（daemon IPC 双端同包发布，理论无需双名，但 daemon server 与旧版本 CLI 混跑的场景存在，保留一版兼容反序列化）。
- `PerfError` 零改动。

**P2-6b（Batch 3，major）**：移除数字 `ErrorCodes` 公共导出形态（保留内部映射表），`docs/guides/errors.md` 表格重排为字符串码主列。

### 修改文件清单

- `src/protocol/errors.ts`（映射表 + code 语义切换 + serialize/deserialize）、`src/daemon/client.ts`（DaemonError 前缀 + 兼容）、`src/daemon/server.ts`（serialize 校验）、`src/cli/formatter.ts`（writeCliError 按 type 而非 code 分派——现状已按 type，确认无数字匹配）。
- 全仓 `grep -rn "\.code ==="` 清点数字匹配点（`daemon/autostart.ts:100` 为字符串匹配，改 `daemon.protocol_mismatch`）。
- `docs/guides/errors.md` 全表重排；`clients/python/` errors.py 对应更新 + `test_client.py` 的 `test_api_error_fields_are_restored` 用例。

---

## 五、Batch 2 / Batch 3：handle 化与别名退役（P2-1、P2-2）

### P2-2 别名退役（Batch 2 标注 → Batch 3 移除）

盘点确认的别名对（保留方 → 退役方）：

| 保留 | 退役 | 位置 | 备注 |
| --- | --- | --- | --- |
| `protocolCapabilities()` | `getCapabilities()` | `debugger.ts:642/647` | 语义更准确 |
| `launchArgs` | `args` | `sdk/launch.ts:104` | 与 config/daemon 字段名一致 |
| `maxRows` | `limit` | `sdk/format/index.ts:395` | 语义明确 |
| `dbg.perf`（getter） | `perfAsync()` | `debugger.ts:1735/1791` | getter 同步 `ensurePerfClient` 已覆盖场景 |
| `format.markdown` | `PerfClient.renderMarkdown()` | `perf/client.ts:653` | 归位到 format 模块 |
| `handle.cancel()` | `unwatch()` / `removeLogpoint()` | 归 P2-1 | 见下 |
| perf query 主入口 | 顶层重复导出函数 | `sdk/perf/index.ts` | `createPerfQuery` 等工厂保留，模块内双入口函数合并 |

执行：Batch 2 给退役方统一 `@deprecated JSDoc`（注明替代项与移除版本）+ `skills`/`examples` 全量切换到保留方；Batch 3 移除。

### P2-1 handle 化（Batch 3）

**目标形态**（JDI EventRequest 模式）：

```ts
// src/sdk/debugger.ts
export interface BreakpointHandle {
  readonly id: string;
  readonly location: string;
  readonly enabled: boolean;
  enable(): Promise<void>;
  disable(): Promise<void>;
  update(options: BreakpointOptions): Promise<void>;  // condition/hitCount
  remove(): Promise<void>;
}
```

- `breakpoint()` 返回类型 `Promise<string>` → `Promise<BreakpointHandle>`。**缓解迁移**（过渡期重载已不可行——返回类型只有一个）：`removeBreakpoint(id: string | BreakpointHandle)`、`enableBreakpoint`/`disableBreakpoint`/`breakpoints()` 接受 handle 联合类型，内部 `typeof x === "object" ? x.id : x`，使旧式 id 用法与新 handle 混用不炸；`BreakpointHandle.valueOf()` 返回 id 字符串，避免对象在字符串上下文显示 `[object Object]`。
- SDK 内部改造点：`continueTo`（临时断点 id）、`breakpointHitCounts`、`importBreakpoints`/`exportBreakpoints`、logpoint 底层断点（`logpoint.ts` 的 `breakpointId` 字段）。
- 取消通道统一：`WatchHandle.cancel()`（同步，`debugger.ts:98`）与 `LogpointHandle.cancel()`（异步，`logpoint.ts:25`）统一为 `cancel(): Promise<void>`；WatchHandle 内部 `clearInterval` 后 resolve 即可，调用方未 await 行为不变。`unwatch(handle)`/`removeLogpoint(handle)` 标 `@deprecated`（Batch 2），Batch 3 移除。
- CLI 不受影响（`dap` CLI 直接操作 `SessionManager`，不经 SDK handle 层——`src/cli/commands/breakpoints.ts` 无需改动）。
- 测试：`src/sdk/__tests__/breakpoints.test.ts`（handle 全生命周期）、`concurrency.test.ts` 回归、`logpoint.test.ts` 双通道兼容。

---

## 六、Batch 3：LaunchOptions/AttachOptions 索引签名收紧（P2-7）

### 现状

`sdk/launch.ts:50,68` 两个接口均带 `[key: string]: unknown`，意图是协议透传；副作用：拼写错误字段静默通过（如 `progam`）、`config["launchArgs"]` 类访问无类型检查。显式字段已覆盖：`protocol/host/port/program/args/launchArgs/env/cwd/timeout(Ms)/sourceMap/target/pid/launchConfig/daemon`。

### 设计

1. 移除两个索引签名；透传需求收口到显式逃生舱：

```ts
/** Protocol/adapter specific passthrough (e.g. DAP initialize extensions) */
adapterOptions?: Record<string, unknown>;
```

2. `resolveLaunchProtocol`/`normalize` 逻辑（`launch.ts:96-167`）与 `daemon/launch.ts` 读取点（`173`/`270`）同步：除已知字段外，`adapterOptions` 合并进协议透传（DAP 的 `launchConfig` 保持独立字段不变）。
3. `types/config.ts` Zod schema：`DebugConfigSchema` 若为 strict 模式需同步 passthrough 收口；`cli/commands/session.ts:163` 的 `config["launchArgs"] = programArgs` 改为直接属性赋值（显式化后类型可查）。
4. 一次性破坏（major）：无 deprecated 双轨（索引签名收紧无法双轨），`examples/`、`docs/` 全量核对无裸透传字段用法。

---

## 七、Track P：Python 门面 parity（P2-8）

### 现状

`clients/python/` 原仅有 `DaemonClient` 薄 IPC 客户端；`clients/python/PARITY.md` 已登记方法映射矩阵与缺口清单，`test_parity.py` 守护矩阵。**P2-8a 已交付**：`clients/python/src/cli_debugger_daemon/facade.py` 提供同步 `Debugger` 门面（会话采纳/断点/等待停止/evaluate/terminate/上下文管理器），`tests/test_facade.py` 守护行为。

### 设计（分两期）

**P2-8a 最小门面（`clients/python/src/cli_debugger_daemon/facade.py`，新增 `Debugger` 类）**：

```python
class Debugger:
    @classmethod
    def connect(cls, socket_path=None, connect_timeout_ms=None) -> "Debugger"
    def launch(self, config: dict) -> "Debugger"              # daemon debug
    def attach(self, session_id=None) -> "Debugger"
    def breakpoint(self, location, condition=None, bp_type=None, hit_count=None) -> str
    def wait_for_stop(self, timeout_ms=30000) -> dict | None  # await_stop 包装
    def locals(self, thread_id=None, frame_index=0) -> list
    def evaluate(self, expression, thread_id=None) -> dict    # invoke("eval", ...) 逃生舱
    def output(self) -> dict
    def terminate(self) -> None                               # stop + close
    # 事件：同步轮询 wait_for_event + 可选 background thread 回调（不做 asyncio 全量事件环）
```

设计约束：
- 传输层（`transport.py`）当前为线程 + socket 模型，门面保持**同步 API**（与现有 `DaemonClient` 一致），asyncio 包装留待用户侧或后续独立门面。
- 命名与 TS 对齐（`wait_for_stop` ↔ `waitForStop`、snake_case），PARITY.md 矩阵升级为双列（TS 方法 ↔ 门面方法 ↔ 薄客户端方法）。
- parity 测试升级：`test_parity.py` 增门面方法存在性守护；`test_e2e_daemon.py` 增门面最小闭环用例（launch → breakpoint → wait_for_stop → locals → terminate）。

**P2-8b assert/watch 等价物**（后续）：`Debugger.asserts` 命名空间对齐 TS `assert` 模块 13 断言的高频子集（`hit_breakpoint`/`variable`/`paused`/`running`），watch 以轮询实现。依赖门面稳定后启动。

---

## 八、风险清单

| 风险 | 缓解 |
| --- | --- |
| P2-1 handle 化破坏旧式 id 用法 | `removeBreakpoint(string | BreakpointHandle)` 联合类型 + `valueOf()`，examples/skills 同步更新 |
| P2-5 camelCase 改名影响用户事件监听 | 仅 `vm_death` 一处双名兼容 emit；daemon 同包发布无跨版本 IPC 问题 |
| P2-6 数字码被外部脚本匹配 | `serializeAPIError` 保留数字字段一版；errors.md 提供新旧对照表 |
| P2-3 `.debugger.toml` 旧键 | schema deprecated 别名，`resolve.test.ts` 断言旧键继续生效 |
| P2-7 隐藏的裸透传字段 | 收紧前全仓 `grep -rn 'config\["'` 与 examples/docs 核对，`e2e` 全跑 |
| daemon 旧版 server + 新版 client 混跑 | `deserializeAPIError` 双形态兼容保留一个 minor 周期 |

## 九、验收清单（每批次）

1. `npm run typecheck` / `npm run lint` / `npm test` / `npm run test:e2e` / `npm run test:daemon-e2e` 全绿。
2. `docs/guides/errors.md`、`docs/guides/deployment.md`、`README.md`、`skills/cli-debugger-sdk/`、`examples/`、`clients/python/PARITY.md` 与代码同批更新（AGENTS.md 维护约定）。
3. 新增 API 在 `src/sdk/index.ts`/`src/daemon/index.ts` 公共导出面登记，`npm run docs:api` 重新生成核对。
4. JSDoc：新形态为首选入口；退役形态 `@deprecated` 注明替代项与移除版本。
