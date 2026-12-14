# 目录结构与模块治理方案（2026-12-14）

## 1. 背景

基于对 `main` 分支（HEAD `81419e9`）的目录结构与依赖分析，`cli-debugger`
整体分层清晰（`types → protocol/cdp → session → daemon/sdk → cli`，`perf`
为自包含域），层间依赖实测零违规，`typecheck` 通过、单测全绿。主要问题集中在
**规模治理**而非结构性错误，表现为：

- `src/perf` 体量失衡：182 文件 / 约 34.7k 行，约占 `src` 的一半，且顶层散落
  15 个无子目录的模块文件；
- 存在多个 >1000 行的超大单文件；
- `package.json` 的 `engines.node`（`>=22.0.0`）过宽，与部分开发依赖要求的
  `^22.13.0` 不一致，安装时触发 `EBADENGINE` 告警；
- 协议成熟度不均、命名存在别名（`debugpy` / `py-debug`）等长期问题。

本方案将问题分为三个阶段，**本轮（P0）只做行为保持（behavior-preserving）的
聚焦重构**，目标是产出中等规模、可审查、可一次性 `git apply` 的 patch；深层
拆分与结构迁移列入 P1/P2，避免一次性引入过大回归风险。

## 2. 设计原则

1. **行为保持**：不改变任何对外 API、能力名、输出顺序、错误码语义、注册表行为。
2. **可审查**：单文件改动尽量小，纯搬移类改动保持内容原样，便于逐 hunk 审查。
3. **依赖方向不变**：维持 `types/ → protocol/cdp → session → daemon/sdk → cli`，
   `perf` 仅依赖 `types/`、`cdp/`、`platform/`，不引入 `perf → cli/daemon` 反向依赖。
4. **收益优先于形式整洁**：不为减少顶层文件数而制造大量无谓 import churn；
   被全域高频引用的基础设施（如 `perf/errors.ts`，139 处引用）保留原位。

## 3. 阶段划分

### P0（本轮，已完成）

| 任务 | 内容 | 风险 | 验证 |
| --- | --- | --- | --- |
| T1 统一引擎约束 | `engines.node` 由 `>=22.0.0` 调整为 `>=22.13.0`，与 ESLint 10 / Vitest 4 等开发工具链的最低 Node 要求对齐（本机低于 22.13 时依赖级 `EBADENGINE` 仍会出现，升级 Node 即消除） | 极低 | `npm run typecheck` + `npm test` |
| T2 `perf` 顶层归并 | 将语义明确的业务型顶层模块归入子目录：`store.ts`+`artifacts.ts` → `store/`；`watch.ts`+`continuous.ts` → `observe/`；`recipes.ts` → `catalog/`。保留 `dispatch`/`errors`/`security`/`capability`/`registry`/`interface`/`schema`/`presets` 于顶层（域基础设施/横切/入口） | 中 | `typecheck` + 全量单测 |
| T3 `catalog` 解耦抽取 | 从 `perf/catalog/entries.ts` 抽取查询逻辑（`getPerfCapability`/`filterPerfCapabilities`/`suggestPerfCapabilities`）到 `catalog/lookup.ts`、选项常量（`DURATION`/`TOP`）到 `catalog/options.ts`；数据数组 `PERF_CAPABILITIES` 保持原文件、原顺序 | 低 | 全量单测（`catalog`/`dispatch` 相关用例） |

#### T2 归并后 `src/perf/` 顶层布局

```
src/perf/
├── index.ts            # 域入口（barrel + 工具注册副作用）
├── dispatch.ts         # 能力调度表（入口级，保留）
├── errors.ts           # 全局错误模型（139 处引用，保留）
├── capability.ts       # 能力探测/可执行文件发现（基础设施，保留）
├── interface.ts        # 工具插件契约（契约，保留）
├── registry.ts         # 工具注册表（基础设施，保留）
├── security.ts         # 生产安全门（横切，保留）
├── schema.ts           # 结果 envelope（契约，保留）
├── presets.ts          # 配置预设（契约，保留）
├── daemon.ts           # daemon 托管命令入口（集成，保留）
├── store/              # 运行存档与制品
│   ├── index.ts        # ← store.ts
│   └── artifacts.ts    # ← artifacts.ts
├── observe/            # 持续观测（由 perf/index 直接导出）
│   ├── watch.ts        # ← watch.ts
│   └── continuous.ts   # ← continuous.ts
└── catalog/
    ├── recipes.ts      # ← recipes.ts
    ├── lookup.ts       # 新增：查询逻辑
    └── options.ts      # 新增：选项常量
```

#### 为何 `entries.ts` 不按运行时物理拆分

`PERF_CAPABILITIES` 的原始顺序**并非**按语言自然分段：`go.pprof.diff`、
`node.heap.diff` 交错出现在 `native.*` 区块中，末尾还混有 `benchmark.compare`、
`flame.render` 等通用能力。若按运行时前缀重排，将改变数组顺序，从而改变
`filterPerfCapabilities` 的下游输出顺序与文档生成顺序，属于行为变更。因此本阶段
只做**数据与查询逻辑的解耦抽取**，数据数组保持原序；「按运行时物理拆分 + 顺序
无关化（如对 filter 结果显式排序）」列入 P1，需配套测试与文档同步。

### P1（后续）

- `perf/catalog/entries.ts` 按运行时拆分为 `catalog/capabilities/*.ts`，并在
  `entries.ts` 以显式顺序表重组，或先让下游消费方对顺序不敏感（显式排序）。
- 抽取 `perf/analysis/native/index.ts`（`NativeProfiler` 单类 1278 行）中的
  各分析器方法为独立协作者模块。
- `perf/dispatch.ts`（979 行）路由表按能力分族拆分。

### P2（后续，需独立 PR）

- 深度拆分 `sdk/debugger.ts`（2207）、`protocol/jdwp/client.ts`（2148）、
  `protocol/dlv/client.ts`（1330）、`daemon/server.ts`（1048）等巨型文件。
- 协议命名收敛（`debugpy` / `py-debug` 双别名策略，需评估向后兼容窗口）。
- 评估 `perf` 独立为 workspace 包、`clients/python` 纳入统一 monorepo 管理。
- 提升覆盖率门禁（当前 statements 65% / branches 52%）。

## 4. 验证方式

1. `npm install`：在 Node ≥ 22.13 环境下确认无依赖级 `EBADENGINE` 告警（本机 22.11 仍会告警，属环境差异而非本包问题）。
2. `npm run typecheck`：全量类型检查通过。
3. `npm test`：`src` 下全部确定性单测通过（基线：199 文件 / 2376 用例）。
4. `git diff` 审查：确认无 `perf → cli/daemon`、`protocol → perf` 等新增违规依赖。

## 5. 风险与回滚

- 归并 T2 涉及跨文件相对导入路径调整，逐文件核对层级（新增一层目录时 `./`
  改 `../`）；通过 `typecheck` 兜底，任何遗漏都会立即暴露。
- 所有改动均为纯搬移与抽取，逻辑语义不变；若验证失败可 `git restore .` 回滚，
  或反向应用 patch。

## 6. Patch 生成

以单个汇总 patch 交付，便于一次性 `git apply`：

```bash
git diff --binary > 0001-structure-refactor.patch
```

应用方在 `main` 同基线（`81419e9`）上执行 `git apply 0001-structure-refactor.patch`。