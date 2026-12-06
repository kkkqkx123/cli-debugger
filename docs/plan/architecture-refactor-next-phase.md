# 架构重构下一阶段任务

## 背景

上一阶段已完成：死模块清理、配置迁入 `sdk/config`、`PerfTargetHint` 下沉到 `types`、CDP transport 独立、daemon 与 perf 解耦、CLI 命令域拆分、perf 的 `api/` 拆为 `analysis/` 与 `profilers/`、公共入口收敛、同名文件/目录消除。当前 `npm test`、类型检查、Lint、构建均通过。

本阶段只处理剩余的结构性问题，不引入新功能，不做兼容层，不创建“v2”模块。所有结构调整与行为修改分开提交，每个任务保持可独立验证。

---

## 任务一：拆分 JDWP 客户端

### 现状

`src/protocol/jdwp/client.ts` 约 2168 行，同时承担：

- socket 生命周期、reader 循环、reply 等待队列、event 队列、命令串行化；
- 线程、栈、挂起/恢复/单步；
- 断点创建、删除、启用/禁用、条件与命中计数；
- 局部变量、字段、对象展开、赋值；
- 表达式求值、类型/符号/元数据查询；
- perf 目标 hint。

已有 `thread.ts`、`vm.ts`、`reference-type.ts`、`method.ts`、`stack-frame.ts`、`object-reference.ts`、`event.ts`、`codec.ts`、`handshake.ts`、`location.ts`、`type-map.ts` 等底层模块，但 client 仍直接持有大量私有状态。

### 目标结构

```
src/protocol/jdwp/
├── client.ts                 # 仅实现 DebugProtocol / ExtendedDebugProtocol 门面
├── session/
│   ├── transport.ts          # socket、reader、reply/event 队列、命令链
│   └── context.ts            # JDWP 命令执行上下文（idSizes、config、执行器）
├── features/
│   ├── execution.ts          # threads / stack / state / suspend / resume / step*
│   ├── breakpoints.ts        # 断点注册表与全部断点操作
│   ├── inspection.ts         # locals / fields / expandVariable / setField
│   ├── evaluation.ts         # eval 及其求值辅助
│   └── metadata.ts           # type / symbol / target metadata / thread batch
└── 现有底层模块保持不变
```

### 实施步骤

1. 定义 JDWP 命令执行上下文契约：向 feature 模块暴露 `executeCommand`、`idSizes`、`config`、连接状态和断点注册表，禁止 feature 模块直接访问 socket 私有字段。
2. 先迁移 transport/session：socket、reader、reply 队列、event 队列、命令链、超时与错误映射。`JDWPClient` 保留同名方法并委托，行为不变。
3. 迁移断点：断点映射、参数缓存、行/方法/异常/字段/类/线程断点、启用/禁用与信息查询。
4. 迁移执行控制与线程/栈查询。
5. 迁移变量检查、对象展开、字段赋值。
6. 迁移表达式求值与元数据查询。
7. 最后把 `client.ts` 收敛为连接生命周期、能力声明和委托层。

### 验收标准

- `client.ts` 不超过 400 行，单个 feature 模块不超过 500 行。
- 现有 JDWP 单元测试与 mock 协议测试全部通过，协议报文行为不变。
- 为 transport 与断点模块补充独立单元测试：mock socket 的 reply/event 排队、断点类型与命中计数。
- 不出现 feature 模块直接读取 socket 或 reader 私有状态。

### 风险

主要风险是私有状态耦合。通过“先定义上下文契约、每次只迁移一个职责、结构迁移不修改报文逻辑”控制。

---

## 任务二：拆分 DAP 客户端（已完成，2026-12-06）

### 现状（拆分前）

`src/protocol/dap/client.ts` 约 1672 行，`transport.ts` 已独立，但 `BaseDAPClient` 仍同时包含生命周期、事件泵、断点、执行、变量、求值、元数据与扩展命令。`py-debug` 与 `js-debug` 继承该类。

> 已完成：已按目标结构拆分，`client.ts` 收敛为门面（369 行，≤400），各模块均 ≤500 行；现有 DAP、py-debug 测试全部通过。`helpers.ts` 承载 transport 请求/位置解析/线程 ID 映射等共享工具。

### 目标结构

```
src/protocol/dap/
├── client.ts                 # BaseDAPClient 门面与生命周期
├── session.ts                # initialize / configure / 事件泵 / 运行状态
├── events.ts                 # DAP 事件映射与事件队列
├── breakpoints.ts            # set/remove/clear/enable/disable/info
├── execution.ts              # threads / stack / suspend / resume / step*
├── inspection.ts             # locals / fields / setField / expandVariable
├── evaluation.ts             # eval
├── metadata.ts               # type / symbol / thread batch / target metadata
└── extensions.ts             # exceptionInfo / loadedSources / breakpointLocations / terminate / modules
```

### 实施步骤

1. 定义 DAP 客户端上下文：transport、adapter 配置、事件队列、当前线程/停止状态。
2. 先迁移低风险纯逻辑：事件映射、停止原因映射、元数据查询。
3. 迁移断点与执行控制。
4. 迁移变量检查与求值。
5. 迁移扩展命令。
6. `BaseDAPClient` 只保留 transport 生命周期、初始化、能力声明和委托方法；确认 `DebugPyClient` 与 `JsDebugClient` 无需修改继承关系。

### 验收标准

- `client.ts` 不超过 400 行，单模块不超过 500 行。
- DAP、py-debug、js-debug 现有测试通过。
- 为事件映射、断点映射、初始化失败路径补充单元测试。

### 风险

子类依赖 protected 字段与方法。迁移时优先使用上下文对象，不改变子类可见 API；若必须调整 protected 成员，先同步 py-debug/js-debug 并跑对应测试。

---

## 任务三：收敛 perf 的语言轴

### 现状

同一语言存在两套并行实现：

- `src/perf/runtime/<lang>.ts`：`RuntimeProfilerProvider`，负责 detect/cpu/memory/gc/threads/offCpu。
- `src/perf/profilers/<lang>.ts`：具体工具封装，例如 `JvmProfiler`、`GoProfiler`。

`runtime/index.ts` 注册九个 provider，`analysis/analyzer.ts` 又直接实例化各语言 profiler。新增语言需要同时改两处。

### 目标结构

```
src/perf/
├── languages/
│   ├── jvm/
│   │   ├── runtime.ts        # RuntimeProfilerProvider
│   │   ├── profiler.ts       # JvmProfiler
│   │   └── index.ts
│   ├── go/
│   ├── python/
│   ├── node/
│   ├── rust/
│   ├── dotnet/
│   ├── ruby/
│   ├── php/
│   └── native/
├── runtime/
│   ├── provider.ts           # 仅保留通用注册表与接口
│   └── index.ts              # 从 languages 注册内置 provider
└── analysis/                 # 通用分析器保持不变
```

### 实施步骤

1. 建立 `languages/` 目录与迁移映射表，先迁移互相依赖较少的语言：`go`、`python`、`node`。
2. 第二批迁移 `jvm`、`rust`、`dotnet`。
3. 第三批迁移 `ruby`、`php`、`native`。
4. 每批只做文件移动与 import 更新，不修改 provider 或 profiler 逻辑；`runtime/index.ts` 的注册顺序和幂等行为保持不变。
5. 最后删除空的 `runtime/<lang>.ts` 与 `profilers/` 目录。
6. 增加一致性测试：每个已注册 runtime 都有对应语言目录，每个语言目录最多注册一个 provider，重复注册仍被拒绝。

### 验收标准

- 新增语言只需在 `languages/<lang>/` 下提供 runtime 与 profiler，并在 `runtime/index.ts` 注册一次。
- `analysis/` 不再直接依赖 `profilers/` 路径。
- perf 全部单元测试通过，runtime provider 注册数量与顺序符合预期。

### 风险

迁移面较大但机械。用 import 重写脚本分批执行，每批一次类型检查；禁止在同一批中修改逻辑。

---

## 任务四：拆分 SessionManager

### 现状

`src/session/manager.ts` 约 364 行，混合了：

- 会话注册表、当前会话、活动线程/帧状态；
- 客户端工厂与创建/注册流程；
- 断点启用/禁用的本地模拟；
- `SessionInfo`、`AutoContext`、`OutputMode` 类型。

### 目标结构

```
src/session/
├── manager.ts        # 对外门面，保持现有公共方法
├── store.ts          # 会话记录、当前会话、活动线程/帧
├── breakpoints.ts    # inspect 能力委托与本地模拟
├── types.ts          # SessionInfo / SessionState / AutoContext / OutputMode
└── __tests__/
```

### 实施步骤

1. 把类型移到 `session/types.ts`，更新 `cli/context.ts`、`daemon/server.ts`、`sdk` 与根入口的导入。
2. 抽出 store：会话增删、当前会话切换、活动线程/帧、列表信息。
3. 抽出断点启用/禁用模拟，`SessionManager` 仅委托。
4. 保留 `SessionManager` 全部公共方法签名，避免 CLI/daemon/SDK 行为变化。
5. 增加 store 与断点模拟的独立单元测试。

### 验收标准

- `manager.ts` 不超过 150 行。
- `SessionManager` 公共 API 不变，现有 daemon、CLI、SDK 测试通过。
- 断点模拟有独立测试覆盖扩展协议缺失时的回退路径。

---

## 任务五：明确 platform 的归属

### 现状

`src/platform/` 仅被 `perf/target/resolver.ts` 使用，包含进程发现接口与 Linux/Windows/其他平台的实现。

### 方案

推荐移动到 `src/perf/target/discovery/`，因为当前只有 perf 的目标解析使用它，放在 perf 域内可以避免顶层出现“猜测未来复用”的模块。

如果未来调试器本身也需要进程发现，再把它提升为共享系统能力，并在 `types/` 中定义稳定契约。

### 实施步骤

1. 移动 `interface.ts`、`process.ts`、`process-unix.ts`、`process-windows.ts`、`process-other.ts`、`index.ts`。
2. 更新 `perf/target/resolver.ts` 的导入。
3. 补充平台选择与进程信息解析的单元测试（可在现有平台条件下跳过不适用的分支）。
4. 删除空目录并更新架构文档。

### 验收标准

- 顶层 `src/` 不再有仅被 perf 使用的模块。
- 进程发现测试通过。

---

## 任务六：清理剩余死代码与重导出

### 内容

- `src/protocol/types.ts` 仅是集中类型的重复重导出，目前没有实际引用，删除并确认 `src/protocol/index.ts` 继续从 `src/types` 导出。
- 扫描移动后遗留的空目录、不可达 barrel、重复类型重导出。
- 检查 `perf/types/target.ts` 对 `PerfTargetHint` 的重导出是否仍有必要；若仅用于兼容旧的 perf 内部导入，改为直接从 `types/perf` 导入。
- 更新 `skills/architecture.md` 与 `AGENTS.md` 的目录说明。

### 验收标准

- 无未引用文件、无空目录、无重复公共类型入口。
- 类型检查、Lint、构建通过。

---

## 任务七：让 perf 成为真正可选的域

### 现状

根入口已不再直接导出 perf，但 `src/sdk/index.ts` 导出 `sdk/perf`，且 `src/sdk/debugger.ts` 静态 import `supportsPerf` 与 `createPerfClient`。因此 `import { Debugger } from 'cli-debugger'` 仍会加载 perf 域及其工具/运行时注册副作用。

### 方案

把 perf 访问从 `Debugger` 核心类中移出，改为显式入口：

- `Debugger` 只保留调试能力。
- 需要性能分析时使用 `cli-debugger/sdk/perf` 的 `createPerfClient`，或在 `Debugger` 上提供异步的 `resolvePerf()` 方法。
- `supportsPerf` / `PerfCapable` 下沉到 `types/perf.ts` 或一个只依赖类型的轻量模块，避免 `sdk/debugger` 引入 perf 实现。
- 更新 `examples/`、`README.md`、`skills/` 中的用法。

### 实施步骤

1. 把能力检测契约移出 `perf/index`，确保 `Debugger` 可以零成本判断目标是否支持 perf。
2. 移除 `Debugger.perf` 同步 getter，改为 `sdk/perf` 子路径入口或异步方法。
3. 更新 `sdk/index.ts` 的导出；保留 `cli-debugger/perf` 与 `cli-debugger/sdk/perf`。
4. 增加导入副作用测试：导入根入口后，perf 工具注册表应为空；导入 `cli-debugger/perf` 后才注册。

### 验收标准

- `import { Debugger } from 'cli-debugger'` 不执行 perf 工具与 runtime provider 注册。
- `cli-debugger/perf`、`cli-debugger/sdk/perf` 正常工作。
- 文档与示例同步更新。

### 风险

这是公共 API 变更，允许不做兼容。必须与文档、示例、e2e 用例同批更新。

---

## 任务八：把分层规则变成自动检查

### 目标

把当前人工遵守的依赖方向固化为 CI 检查，防止后续任务再次引入倒置。

### 允许的依赖边

- `types` 不依赖任何层。
- `protocol` 只依赖 `types` 与 `cdp`。
- `session` 只依赖 `protocol` 与 `types`。
- `daemon` 只依赖 `ipc`、`protocol`、`session`、`types`；`standalone.ts` 作为组合根允许副作用导入 `perf/daemon`。
- `perf` 只依赖 `types`、`cdp`、`platform`（迁移后为 `perf/target/discovery`）、`ipc/commands`；不得依赖 `protocol`、`daemon`、`cli`、`sdk`。
- `sdk` 可以依赖 `types`、`protocol`、`session`、`daemon`、`perf`、`ipc`。
- `cli` 可以依赖 `types`、`session`、`daemon`、`sdk`、`perf`、`ipc`；不得直接依赖具体协议实现，只能通过协议注册表或类型。
- 根入口只依赖 `types`、`session`、`sdk`，并执行协议注册副作用。

### 实施方式

优先使用现有 ESLint 能力；若 `no-restricted-imports` 无法表达目录级规则，增加一个无第三方依赖的检查脚本，遍历 `src` 的相对导入并校验上面的边。脚本接入 `npm run lint` 或独立 `npm run check:architecture`。

### 验收标准

- 故意加入一条倒置导入时检查失败。
- 正常代码零告警。
- 架构文档与检查规则一致。

---

## 任务九：评估 daemon 与 SDK 的进一步拆分（可选）

在两个协议客户端拆分完成后，再评估是否继续拆分：

- `daemon/server.ts` 约 755 行：可拆为请求分发、事件轮询、会话生命周期、认证与连接管理。
- `sdk/debugger.ts` 约 987 行：可拆为连接生命周期、断点、检查、求值、watch、事件订阅。

这两项不是当前必须完成的任务。只有在文件继续增长或单次修改需要跨多个职责时才执行，避免为拆分而拆分。

---

## 任务十：评估是否拆分为 monorepo

### 前置条件

- perf 已成为真正可选域。
- 分层检查脚本稳定运行。
- 语言轴收敛完成，`languages/` 成为唯一扩展点。

### 评估结论

当前不建议立即拆分。只有在以下情况出现时才考虑：

- perf 需要被独立发布或被其他项目单独消费；
- 依赖隔离（例如 perf 需要独立的 optional dependency）成为实际问题；
- 构建时间或发布节奏要求独立包。

如果拆分，优先按 `packages/debugger`、`packages/perf`、`packages/cdp` 划分，而不是按“新旧版本”划分。

---

## 建议执行顺序

1. 任务六：清理死代码与重导出。
2. 任务八：接入分层检查。
3. 任务一与任务二：协议客户端拆分（两者独立，可并行）。
4. 任务三：perf 语言轴收敛。
5. 任务四：SessionManager 拆分。
6. 任务五：platform 归属调整。
7. 任务七：perf 可选化与公共 API 调整。
8. 任务九与任务十：按实际增长情况评估。

先做清理与检查，再做结构迁移，可以让后者在受控边界内进行。协议与 perf 的任务互不影响，适合分批推进。

---

## 通用约束

- 结构迁移不改变行为；行为变更单独任务、单独测试。
- 不保留旧路径、兼容层或“v2”模块；移动后直接更新全部引用。
- 不升级版本号。
- 每批改动只跑一次类型检查、一次 Lint 和目标测试；完整测试放在批次收口时执行。
- 用户可见变更（CLI 入口、daemon、公共 API）必须做一次构建与冒烟验证。
- 每个任务完成后同步更新 `skills/architecture.md`、`AGENTS.md` 与相关 `docs/perf` 文档。

---

## 总体验收

- 单元测试、daemon-e2e、可用工具链下的 e2e 全部通过。
- 除数据型文件（如 `perf/catalog/entries.ts`）外，单文件不超过 800 行。
- 依赖矩阵符合允许边，检查脚本无告警。
- `import { Debugger }` 不触发 perf 域注册（任务七完成后）。
- 无死目录、死文件、重复类型入口；文档结构与实际一致。
