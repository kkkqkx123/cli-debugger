# Monorepo / Workspace 评估与迁移清单（WS6 · RW-12）

状态：**评估结论（本轮交付）**
基线：`main`（含 WS2/WS3 收口）
范围：评估把 `perf` 拆为独立 workspace 包、把 `clients/python` 纳入统一 monorepo 的可行性与迁移路径。本文件只给结论与清单，不落地破坏性改动。

---

## 1. 现状盘点

| 维度 | 现状 | 证据 |
| --- | --- | --- |
| 包形态 | 单包（single package），`exports` 已按子路径暴露 12 个入口 | `package.json` `exports` |
| perf 依赖边界 | `perf` 只依赖 `types/` 与 `cdp/`，不依赖 `cli/`、`daemon/` | `AGENTS.md`、`docs/architecture/perf-domain.md` |
| perf 公开面 | 已通过 `./perf` 子路径导出 `src/perf/index.ts` | `package.json` `exports["./perf"]` |
| Python 客户端 | 独立 `clients/python`（pyproject + src + tests + PARITY.md） | `clients/python/**` |
| 构建 | `tsc -p tsconfig.build.json` 单次编译到 `dist/` | `package.json` `build` |
| 覆盖率门禁 | `vitest.config.ts` 已内含 v8 覆盖率阈值 | `vitest.config.ts` |

结论：**`perf` 已具备被抽为独立包的边界条件**（依赖方向干净、已有公开入口）；`clients/python` 已是一个准独立子项目，当前以仓库内目录形式共存。

## 2. 选项与结论

### 选项 A：保持单包，仅强化子路径导出（推荐，近期）
- 维持单一 `package.json`，继续用 `exports` 子路径暴露 `./perf`、`./sdk`、`./daemon` 等。
- 收益：零迁移风险、构建与发布流程不变；已能满足“使用方按域引入”的诉求。
- 代价：无法独立版本化 `perf`；跨域改动仍需整包发版。

### 选项 B：npm workspaces —— 抽 `packages/perf`（中期，建议下一 minor 后评估）
- 将 `src/perf` 抽到 `packages/perf`，以 `@cli-debugger/perf` 发布，`types/` 与 `cdp/` 抽为 `@cli-debugger/core`（或保留在根包 re-export）。
- 依赖方向强制由 workspace 依赖图约束（`perf` 只 `dependsOn core`），可根治反向依赖。
- 收益：`perf` 可独立发版；CI 可按包缓存与并行构建。
- 代价：需引入 `pnpm/npm workspaces`、调整 `tsconfig` project references、发布脚本与 `exports` 重定向；一次性改造面较大。

### 选项 C：统一 monorepo（npm/pnpm workspace + `clients/python` 纳入）
- 在选项 B 基础上，把 `clients/python` 与 `packages/perf`、根包一起纳入同一 workspace 树，共享版本、CHANGELOG、CI 矩阵。
- 收益：单一仓库单一发布编排，语言客户端与 TS 核心同源演进（PARITY 可自动校验）。
- 代价：跨语言构建/发布编排复杂度最高，需定义 Python 与 TS 的版本对齐策略。

**结论**：本轮采用 **选项 A**（已具备、零风险）；把 **选项 B 列为下一 minor 后的独立 PR**，**选项 C 作为长期目标**。不在此阶段引入破坏性目录搬迁。

## 3. 迁移清单（面向选项 B/C，供后续执行）

### 3.1 目录与依赖
- [ ] 新建 `packages/core`：迁移 `src/types/`、`src/cdp/`（或保留在根包并以 `exports` re-export，避免破坏 `./types` 使用方）。
- [ ] 新建 `packages/perf`：迁移 `src/perf/`，`package.json` 声明 `dependencies: { "@cli-debugger/core": "workspace:*" }`。
- [ ] 根 `package.json` 增加 `"workspaces": ["packages/*"]`；`./perf` 入口改为 re-export `@cli-debugger/perf`。
- [ ] 校验无 `perf → cli/daemon` 反向 import（当前无，守护测试保留）。

### 3.2 构建与类型
- [ ] 为每个包添加独立 `tsconfig.json`，根 `tsconfig.json` 用 project references（`composite: true`）。
- [ ] `npm run build` 改为按依赖拓扑构建（`tsc -b`）。
- [ ] 保留根 `typecheck`（`tsc -b --noEmit` 或分包含 `--noEmit`）。

### 3.3 测试与覆盖率
- [ ] 各包独立 `vitest` 运行 + 覆盖率；根汇总报告。
- [ ] `perf` 包的 e2e（`tests/e2e/scenarios/perf/**`）迁移到 `packages/perf/tests` 或保留在根 e2e 并依赖 workspace 包。
- [ ] 覆盖率阈值按包分别设定（沿用当前 `statements 65 / branches 52 / functions 66 / lines 65` 思路，按包实测微调）。

### 3.4 Python 客户端
- [ ] `clients/python` 迁入 `packages/python-client`，`pyproject.toml` 保留。
- [ ] 增加 PARITY 自动校验任务：对比 TS SDK 与 Python 门面的公开方法集（基于 `docs`/typedoc JSON 与 Python `__all__`）。
- [ ] CI 增加 Python 版本矩阵（3.10–3.12）与 `clients/python/README.md` 的安装/发布流程。

### 3.5 发布
- [ ] 采用 `changesets`（或等价）按包生成版本与 CHANGELOG。
- [ ] 发布顺序：`core → perf → root`；Python 单独走 `twine`。
- [ ] 记录 breaking 变更迁移说明（关联 WS6 SDK Batch 3：索引签名收紧、别名退役、`cancel()` Promise 化）。

## 4. 风险与对策

| 风险 | 对策 |
| --- | --- |
| `exports` 重定向导致使用方断链 | 选项 B/C 落地前保留旧子路径 re-export 一个版本 |
| project references 配置漂移 | `tsc -b` 强制拓扑 + CI 全量 typecheck |
| Python 与 TS 版本不一致 | PARITY 任务 + 发布清单强校验 |
| 覆盖率按包切片后整体下降 | 分包含阈值 + 根汇总不降 |

## 5. 与 WS6 其它子项的关系

- **RW-10（CLI 参数收敛）**：`--view`、`--format`/`--output` 别名、`exec/break/inspect` 命令树已在仓库落地；命令树“大版本”改名另见 `docs/plan/cli-command-parameter-refinement.md` 阶段三。
- **RW-11（SDK API Batch 3）**：索引签名收紧、别名退役、`cancel()` Promise 化均为 major 破坏性切换，按 `docs/plan/phase2-api-convergence-design.md` 在 major 版本执行；本阶段不落地以避免破坏现有 2444+ 用例。
- **RW-12（覆盖率门禁）**：`vitest.config.ts` 已含阈值；本文件补齐 monorepo 评估结论与迁移清单。
