# SDK 设计评审问题清单与修改方案

> 评审范围：SDK 执行链路（`src/sdk/`）、daemon 远程调用链路（`src/daemon/`）、协议层事件机制（`src/protocol/`）、部署形态（package.json / README / socket 布局）。
> 评审日期：2026-12-06
> 状态：第一批（P 系列：P1-1 waiter 化、P1-2 invoke 路由表、P1-3 eval 错误语义、P3-1 文档修正）与第二批（B 系列：B1 能力声明化、B2 事件推送、B3 依赖对齐）均已实施并通过验证；P2-1 / P2-2 输出细化设计（见第五章），留待独立执行。

## 一、总体结论

架构分层（`types → protocol/cdp → session → daemon + sdk → cli`）执行严格，子路径导出边界清晰。核心设计亮点：

- `DaemonProtocolClient implements DebugProtocol` 适配器 + `SessionManager.setClientFactory` 工厂注入（`src/daemon/remoteProtocol.ts:297`、`src/sdk/debugger.ts:409`）：只替换一个工厂函数，整条调用栈即可在直连/daemon 模式间透明切换，无侵入、无重复代码。
- stop 事件水位线（`src/sdk/debugger.ts:651`）正确消除 resume → waitForStop 之间的事件丢失窗口，失败时优雅降级为调用时语义。
- 安全默认值扎实：socket 0600 / 目录 0700、token 握手、invoke 方法白名单、危险 perf 命令双重确认。
- 目标进程 shim 进程组防孤儿（`src/daemon/launch.ts`），覆盖 daemon 被 SIGKILL 的场景。

以下为评审发现的问题，按优先级排列。**其中"事件轮询延迟"一项在深入核实后对初判做了修正**，详见 2.1。

---

## 二、问题清单

### P1-1 事件等待链路中的忙等轮询（已修正认知，部分实施）

**初判**：SDK → daemon → 协议层三层 200ms 轮询叠加，事件延迟最坏 200ms。

**核实后修正**：逐层确认实际形态后，真实情况比初判好：

| 层 | 实现形态 | 事件延迟 |
|---|---|---|
| JDWP 协议层 | socket reader 循环解码事件，`enqueueEvent` 直接唤醒 `eventWaiters`（`src/protocol/jdwp/client.ts:1178-1189`），完全事件驱动 | ≈0 |
| daemon 事件缓冲采集 | `pollSession` 以 `waitForEvent(pollIntervalMs)` **阻塞等待**而非定时扫描（`src/daemon/server.ts:292`），事件到达立即入缓冲 | ≈0（受协议层形态影响） |
| SDK pollLoop / daemon IPC waitForEvent | `waitForEvent(200)` 为阻塞等待，有事件立即返回（`src/sdk/events.ts:274-307`） | ≈0 |
| **DAP 协议层** | `waitForEvent`/`waitForStopEvent` 内部 `delay(50)` 忙等循环（`src/protocol/dap/client.ts:1339-1344, 1370`） | 最坏 50ms，且每 50ms 空醒一次 |
| **js-debug 协议层** | 同样 `delay(50)` 忙等（`src/protocol/js-debug/cdp-client.ts:697-702, 720`） | 最坏 50ms |
| DLV 协议层 | 内部 100ms 轮询 `getState` RPC（`src/protocol/dlv/client.ts:579`） | 最坏 100ms；受 Delve RPC 无事件 API 限制，属协议层固有成本 |

**结论**：全线"200ms 轮询税"不存在；真正可消除的是 DAP 与 js-debug 的 50ms 忙等。DLV 的 state 轮询是 Delve API 限制，无法在当前架构内消除，记录为已知限制。

**修改方案（已实施，第一批）**：DAP 与 js-debug 客户端引入"队列变更通知"waiter：`enqueueEvent` 入队后唤醒等待方，`waitForEvent`/`waitForStopEvent` 空队列时挂起等待唤醒或超时，替代 `delay(50)` 循环。等待方醒来后重新检查队列（保持 skip/回放顺序语义不变）。

**修改方案（已实施，第二批 B2）**：`DebugProtocol` 增加可选 `EventPushCapable` 接口（`setEventHandler(handler | null)`，消费型语义：注册 handler 后事件直接交付、不再入队）。JDWP / DAP / js-debug 三个有 reader/事件管道的协议实现该接口（LLDB 依赖 bridge RPC 阻塞等待、DLV 依赖 state 轮询，不实现，继续走轮询兜底）。daemon 在 `debug` 命令创建会话后通过 `enableEventPush()` 注册 handler 直写事件缓冲，`pollSession` 对 push 会话只保留目标输出 drain 节奏；`closeSession` 注销 handler（在 `removeSession` 之前取出 client，避免拿到已移除的会话）。水位线 / seq / await 语义均建立在事件缓冲之上，无变化。

### P1-2 daemon invoke 分支：反射 + if 特判散落（本次实施）

`src/daemon/server.ts:691-718` 的 invoke 分支存在两类路由逻辑混杂：

1. 字符串白名单 + `(client as unknown as Record<string, unknown>)[method]` 反射调用（`server.ts:709`）；
2. `enableBreakpoint`/`disableBreakpoint` 走 daemon 侧 SessionManager（模拟 fallback 需跨 CLI 进程持久化）的 if 特判（`server.ts:700-708`）；
3. `resume` 成功后维护 `pausedStates` 的副作用特判（`server.ts:716`）。

**问题**：新增特殊路由需要同时改白名单、if 链、（可能）反射副作用三处；白名单不按协议能力过滤（不支持 eval 的协议也会被放行到运行时报错）。

**修改方案（已实施，第一批）**：将特殊路由收敛为构造期注册的 `invokeOverrides` 路由表（method → handler），invoke 分支查表分发，未命中走反射。副作用（`resume` → `pausedStates`）与替代路由（enable/disable → manager）统一入表，消除 if 链。

**修改方案（已实施，第二批 B1）**：白名单声明化——`daemon/protocol.ts` 将扁平 `INVOKE_WHITELIST` 改为结构化 `INVOKE_METHODS: { method, requiresFeature?: FeatureName }[]`（`INVOKE_WHITELIST` 由其派生导出，外部引用不受影响）。invoke 分支按 spec 校验：未列入 → `method_not_allowed`；列入但会话缺少 `requiresFeature`（经 `hasFeature` 判定，优先 `supportsFeature`，回退方法存在性检查）→ `unsupported_operation`，错误语义分离。enable/disable 断点刻意不设 feature 门控（SessionManager 对所有协议有模拟 fallback）；eval、getBreakpointInfo、getTypeInfo、getSymbol、getTargetMetadata、getThreadBatchInfo、expandVariable 按各自 FeatureNames 门控。

### P1-3 `DaemonProtocolClient.eval` 错误语义丢失分类（本次实施）

`src/daemon/remoteProtocol.ts:192-210` 将 eval 异常吞掉转为 `{ value: "", error: message }`，`DaemonError.code`（如 `method_not_allowed`、`session_not_found`）被丢弃。调用方无法程序化区分"协议不支持"与"会话丢失"。

**修改方案（本次实施）**：返回值增加可选 `errorCode?: string` 字段，捕获 `DaemonError` 时保留 code；`error: string` 字段语义不变，向后兼容。同步扩展 `remoteProtocol.ts` 中 eval 的返回类型标注。

### P2-1 `Debugger` 类过大（后续项）

`src/sdk/debugger.ts` 1969 行，聚合连接、断点、日志点、数据断点、watch、输出采集、perf、daemon 会话管理、多目标编排。facade 模式本身合理，但继续膨胀将影响可维护性。

**修改方案（后续）**：按域拆分为内部协作模块（如 `sdk/breakpoints.ts`、`sdk/watch.ts`、`sdk/logpoints.ts`、`sdk/daemon-session.ts`），`Debugger` 保留为薄 facade。需要 `src/sdk/__tests__/` 全量回归（现有 breakpoints/concurrency/headless/logpoint 等 9 个测试文件是安全网）。**本次不实施**，避免与 P1 修复耦合引入回归。

### P2-2 CLI"每命令一进程 + attach"的开销（后续项）

daemon 模式下每条 `dap --daemon <cmd>` 完整走 connect → hello(token) → attach → 命令 → detach 往返；交互式脚本高频调用偏重。SDK 侧已有 `connectViaDaemon` 复用连接补偿。

**修改方案（后续）**：CLI 增加 REPL / `--script` 批量模式，单进程内复用 DaemonClient 顺序执行多条命令。涉及 CLI 命令层重构，独立评估。

### P3-1 文档与依赖版本不一致（本次实施）

- README「技术栈」写 TypeScript 5.9.3，package.json 实为 `typescript ^6.0.2`；
- `engines.node >=22` 配 `@types/node ^25`，类型版本超前于运行时大版本。

**修改方案（已实施）**：README 版本号修正为与 package.json 一致；`@types/node` 由 `^25.6.0` 降级为 `^22.20.7`（与 `engines.node >=22` 对齐），typecheck 全量通过，无 API 类型缺失——说明代码实际未依赖 25.x 独有类型，初判"影响面广"过于保守。

### P3-2 已知限制（记录，不修改）

1. **daemon 仅限本机**：Unix socket / 命名管道意味着客户端与 daemon 必须同机；"容器内目标 + 宿主机 CLI"场景只能进容器执行或在目标主机部署。若需要远程 daemon，需引入 TCP + 认证通道，属产品级决策。
2. **DLV 事件延迟下限 100ms**：Delve RPC 无事件 API，`waitForEvent` 以 state 轮询模拟。若未来 Delve 提供事件订阅，可替换实现。
3. ~~invoke 白名单不按协议过滤~~：已在第二批 B1 实施。

---

## 三、实施内容

### 第一批（P 系列）

| 编号 | 文件 | 修改 |
|---|---|---|
| P1-1 | `src/protocol/dap/client.ts` | `waitForEvent`/`waitForStopEvent` 由 `delay(50)` 忙等改为队列变更通知 waiter；`enqueueEvent` 与断开路径唤醒等待方；删除无调用者的 `delay` |
| P1-1 | `src/protocol/js-debug/cdp-client.ts` | 同上 |
| P1-2 | `src/daemon/server.ts` | invoke 特判收敛为 `invokeOverrides` 路由表 |
| P1-3 | `src/daemon/remoteProtocol.ts` | eval 返回值增加 `errorCode`，保留 `DaemonError.code` |
| P3-1 | `README.md` | TypeScript/Vitest 版本号修正 |

### 第二批（B 系列）

| 编号 | 文件 | 修改 |
|---|---|---|
| B1 | `src/daemon/protocol.ts` | 白名单声明化：`INVOKE_METHODS: { method, requiresFeature?: FeatureName }[]` 结构化定义，`INVOKE_WHITELIST` 由其派生 |
| B1 | `src/daemon/server.ts` | invoke 分支按 spec 校验能力（`hasFeature`），`method_not_allowed` / `unsupported_operation` 语义分离 |
| B2 | `src/protocol/base.ts` | 新增 `EventPushCapable` 接口（`setEventHandler(handler \| null)`）与 `isEventPushCapable` 类型守卫 |
| B2 | `src/protocol/jdwp/client.ts` | 实现 `setEventHandler`；`enqueueEvent` 消费型分流（handler 存在时事件直交付、不入队，consumer 异常不破坏 reader 循环） |
| B2 | `src/protocol/dap/client.ts` | 同上（与 waiter 唤醒并存：无 handler 时入队 + 唤醒） |
| B2 | `src/protocol/js-debug/cdp-client.ts` | 同上 |
| B2 | `src/daemon/server.ts` | `enableEventPush()` 在 `debug` 创建会话后注册 push handler 直写事件缓冲；`pollSession` 对 push 会话只保留输出 drain 节奏；`closeSession` 在 `removeSession` 前取出 client 并注销 handler |
| B3 | `package.json` | `@types/node` `^25.6.0` → `^22.20.7`，与 `engines.node >=22` 对齐 |

### 兼容性说明

- DAP/js-debug 的 waiter 化仅改变内部等待机制，`waitForEvent`/`waitForStopEvent` 的超时、队列顺序、skip 回放语义不变；`drainEvents`、SDK pollLoop、daemon 采集逻辑无感知。
- `EventPushCapable` 为可选接口，未实现的协议（LLDB/DLV/py-debug adapter 之外的自定义协议）行为完全不变；daemon 对不可推送会话自动回退为轮询采集。
- push handler 为消费型分流：注册后事件不再进入协议队列，`waitForEvent`/`drainEvents` 只在无 handler 时可用——daemon 内部事件消费统一走缓冲（`waitForEvent`/`await`/`events`/`output` 命令），语义一致。
- invoke 能力门控只收紧了此前"运行时穿透报错"的场景为明确的 `unsupported_operation`；白名单内容本身无增减。
- eval 的 `errorCode` 为新增可选字段，现有调用方（`src/cli/commands/inspection.ts:111`、`src/sdk/debugger.ts:1466`）无需变更。

### 验证

- `npm run typecheck` 通过
- `npm run lint` 通过
- `npm test`（单元测试，含 sdk/daemon/协议层既有用例）

---

## 四、后续任务细化设计

### 4.1 P2-1 `Debugger` 类拆分（细化设计，独立执行）

**目标结构**：`Debugger` 保留为薄 facade（目标 < 400 行），内部按域拆分到 `src/sdk/internal/`：

```
src/sdk/
├── debugger.ts              # 薄 facade：构造、静态工厂、公共方法委托
└── internal/
    ├── context.ts           # SharedContext：跨模块共享状态（config/manager/events/daemon/水位线/生命周期链）
    ├── connection.ts        # connect/disconnect/terminate/useDaemon/attachDaemonSession/会话切换
    ├── execution.ts         # continue/step/pause/continueTo/waitForStop/stopWatermark 维护
    ├── breakpoints.ts       # breakpoint/remove/clear/enable/disable/hitCounts/import/export/日志点/数据断点
    ├── inspection.ts        # inspect/eval/watch/query/assert/format 模块挂接
    └── output.ts            # OutputCollector + target output pump + daemon output 桥接
```

**关键设计——SharedContext**：拆分的主要阻力是私有状态共享。先提取一个 `SdkContext` 对象持有全部可变状态（`manager`、`_events`、`_config`、`_daemon`、`_stopWatermark`、`_lifecycleChain`、`_logpoints`、`_target/_targetPump` 等），各内部模块以 context 为唯一协作介质；`Debugger` 方法体逐个迁移为 `internal/*.ts` 的函数或类，facade 只剩一行委托。

**迁移步骤（每步独立提交、全量跑 `src/sdk/__tests__` 9 个测试文件）**：

1. 提取 `internal/context.ts`（纯状态搬家，无行为迁移），`Debugger` 持有 context 字段——行为零变化。
2. 迁移 `breakpoints.ts`（最大的独立域，含日志点串行链）。
3. 迁移 `execution.ts`（含水位线捕获/匹配，注意与 logpoint 的交互）。
4. 迁移 `inspection.ts`（query/assert/format 挂接，含 watch 轮询）。
5. 迁移 `output.ts`（OutputCollector + pump，与 daemon output 命令桥接）。
6. 最后迁移 `connection.ts`（生命周期串行链是全局粘合剂，放最后）。

**风险与对策**：`_lifecycleChain`（runExclusive）与 `_logpointChain` 跨域使用，在 context 上封装 `runExclusive()` / `runLogpointSerialized()` 辅助方法而非直接暴露裸 promise 链；`daemon-integration.test.ts` 与 `headless.test.ts` 是行为回归的主要安全网。

### 4.2 P2-2 CLI 批量 / REPL 模式（细化设计，独立执行）

**动机**：daemon 模式下每条 `dap --daemon <cmd>` 都是独立进程，完整走 connect → hello → attach → 命令 → detach 往返；脚本化高频调用开销显著。

**方案**：新增 `dap repl` 子命令与 `--script` 批量模式，单进程复用一条 DaemonClient 连接：

```
dap repl [--daemon] [--socket <path>] [--session <id>]   # 交互式 readline 循环
dap repl --script cmds.txt [--keep-going]                # 批量执行（# 注释、空行跳过）
```

**实现要点**：

1. 新文件 `src/cli/commands/repl.ts`：preAction 不挂载（repl 自管连接生命周期），进入时 `DaemonClient.connect` + `remoteClientFactory` + 一次 `attach`，循环内逐条复用现有 `context.sessionManager` 执行命令实现。
2. 行解析复用 commander 的 `program.parseAsync(line, { from: "user" })`，输出沿用 `formatter.writeResult`，保持 `--json` 语义一致。
3. 退出语义：`exit`/EOF 时统一 `disconnect`；`--keep-going` 时单条失败不中断并记录退出码，默认遇错即停。
4. daemon 断连恢复：循环内捕获 `DaemonError`，提示重连或自动重试一次。

**预估范围**：新增 1 个命令文件 + `cli/index.ts` 注册，不动现有命令实现；测试以 `tests/daemon-e2e/` 增补一个脚本模式用例为主。

### 4.3 可选后续

- CI 工作流（当前仓库无 CI 配置）：至少覆盖 typecheck + lint + unit test，e2e/daemon-e2e 依赖工具链单独跑。
- 远程 daemon（TCP + 认证）：属产品级决策，需同步重估 socket 安全模型（0600/0700、token 握手）在 TCP 上的等价物。
