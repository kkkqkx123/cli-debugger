# P1 模块拆分设计方案（2026-12-14）

## 背景

承接 P0 目录治理（见 `2026-12-14-directory-structure-refactor.md`），本轮处理
P1 的三处**代码级拆分**，基线为 `main@71c14e1`。目标是在保证行为完全不变的前提下
降低超大单文件、按职责分离模块，产出可审查、可一次性 `git apply` 的单个 patch。

## 设计原则

1. **行为保持**：不改变任何对外 API、能力名、数组顺序、错误语义、路由结果。
2. **可审查**：case 体/方法体尽量原样搬移，仅做最小必要的上下文注入。
3. **依赖方向不变**：维持 `perf` 自包含，不引入 `perf → cli/daemon` 反向依赖。
4. **验证兜底**：`typecheck` + 全量单测（基线 199 文件 / 2376 用例）必须全绿。

## 任务 1：`perf/catalog` 按运行时拆分

- **现状**：`entries.ts` 单文件承载 `PERF_CAPABILITIES`（101 条），顺序按语义分组
  且**语言间交错**（如 `go.pprof.diff`、`node.heap.diff` 夹在 `native.*` 区块）。
- **方案**：数据按运行时前缀拆到
  `catalog/capabilities/{core,jvm,go,python,node,rust,dotnet,ruby,php,native}.ts`
  （101 条分布：core 32、jvm 2、go 10、python 9、node 8、rust 4、dotnet 10、
  ruby 5、php 5、native 16）。
- **顺序无关化**：`entries.ts` 维护**显式** `CAPABILITY_ORDER`（101 个 name，原始顺序），
  用 `Map` 重组数组。拆分顺序不再依赖模块拼接顺序，且 `PERF_CAPABILITIES` 顺序与
  拆分前**逐项一致**（已用 diff 校验）。
- 查询逻辑与选项常量已在 P0 分别位于 `lookup.ts` / `options.ts`。

## 任务 2：`perf/dispatch.ts` 路由拆分

- **现状**：`dispatch.ts` 979 行，`dispatchPerfCapability` 为 101 个 case 的巨型 switch
  （`noFallthroughCasesInSwitch` 保证无 fallthrough）。
- **方案**：每个 case 体**原样**抽取为 handler（移除 `case` 标签、包为函数，变量经
  `DispatchContext` 同名解构注入，零改写），按能力族落到
  `dispatch/handlers/{core,go,rust,python,php,jvm,node,dotnet,native,ruby}.ts`。
- 上下文 `DispatchContext`（`analyzer / capabilityName / target / t / options`）定义在
  `dispatch/context.ts`；共享助手 `requireCommand/requireOption/readRequiredText` 抽到
  `dispatch/helpers.ts`。
- 主 `dispatch.ts` 保留 `REMOTE_SUPPORT` 表与能力元数据 API（`capabilityNeedsTarget`
  等），`dispatchPerfCapability` 改为查 `HANDLERS` 表路由；未命中抛 `NotImplemented`
  （与原 `default` 分支等价）。
- 行数：979 → 约 310 行（路由与实现分离）。

## 任务 3：`NativeProfiler` 拆类

- **现状**：`analysis/native/index.ts` 1278 行单类，20+ 方法共享
  `config / runner / timeoutFor / requireConsent / toolPaths / runnerFor`。
- **方案**：抽出共享上下文 `NativeContext`（`native/context.ts`），并按职责拆为 5 个
  协作者：
  - `valgrind.ts`：cachegrind / callgrind / helgrind / drd
  - `stacks.ts`：gdbStack / euStack / pstack
  - `symbolizer.ts`：symbolize / resolveCandidateBinaries / resolveSymbolizerTool /
    resolveDebuginfodUrl / symbolizeProfile / symbolQuality（含 `cachedSymbolizerName`）
  - `perf-ops.ts`：c2c / offCpu / perfMem / perfSched
  - `tool-ops.ts`：gprof / bpftrace / bccTool
- `NativeProfiler` 保留**原 public 方法签名**，转发到协作者；转发签名用
  `Parameters<Ops["m"]>` / `ReturnType<Ops["m"]>` 自动派生，避免手写参数导致漂移。
  选项/结果类型移至 `native/types.ts` 并 re-export。
- 行数：1278 → 约 110 行（`index.ts`）+ 5 个职责化协作者文件。

## 验证结果

- `npm run typecheck`：通过（0 error）。
- `npm test`：199 文件 / 2376 用例通过 / 3 skipped（与拆分前基线一致）。
- `PERF_CAPABILITIES` 顺序：与拆分前逐项 diff 一致，无差异。
- `dispatch` / `analysis` / `catalog` / `recipes` 专项测试全绿。

## 风险与回滚

均为纯搬移与委托，语义不变；如验证失败可 `git restore .` 回滚或反向应用 patch。
`P2`（`debugger.ts` / `jdwp` / `dlv` / `server.ts` 深拆、协议命名收敛、monorepo、
覆盖率提升）留待独立 PR，避免一次性过大回归面。

## Patch

单个汇总 `0002-p1-module-splits.patch`，基于 `main@71c14e1` 生成，可一次性
`git apply` 应用。