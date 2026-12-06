# SDK 发布卫生与文档补救计划

> 状态：本计划中的 P1/P2 代码与文档项已随本文档一并落地；遗留项见文末。
> 背景：对 SDK 执行机制（无头进程内 / daemon 两条路径）、部署形态（npm 包 / `dap` bin）与文档覆盖做了一次全面审查，形成如下问题清单与修改方案。

## 一、审查结论摘要

- 核心架构合理：`SessionManager` 的 clientFactory 注入点是两条执行路径的唯一分叉，SDK/CLI/daemon 三方复用同一套代码；事件 seq 单调编号 + 水位线 + 服务端 await 语义保证了跨进程一致性。
- 质量工程到位：strict TypeScript、1860 个单元测试全通过、Zod 运行时校验、daemon 安全加固（token + 方法白名单 + 能力协商）。
- 短板集中在「发布产物卫生」与「用户侧文档」，均为低成本可修复项，不涉及架构返工。

## 二、问题清单与修改方案

### P1 — 发布产物污染（已修复）

**现象**：`tsc -p tsconfig.build.json` 将 `src/**/__tests__` 一并编译进 dist。`npm pack --dry-run` 实测：1738 个文件 / 6.2MB 解压 / 1.1MB 压缩，其中含 155 个测试 JS 与 868 个 sourcemap。`files: ["dist", "README.md"]` 白名单粒度过粗，无法过滤。

**影响**：npm 用户下载并安装大量永远用不到的测试代码；测试文件中的 mock 与内部工具函数成为事实上的公共面（虽然未被 exports 引用，但仍随包分发）。

**修改方案**：在 `tsconfig.build.json` 中显式 `exclude` 测试目录，构建产物不再包含 `__tests__`。

**涉及文件**：
- `tsconfig.build.json` — 新增 `"exclude": ["node_modules", "dist", "test", "ref", "docs", "src/**/__tests__"]`

**验证方式**：`npm run clean && npm run build` 后 `find dist -path '*__tests__*' | wc -l` 应为 0；`npm pack --dry-run` 文件数与体积显著下降；`npm test`（vitest 直接吃 src，不走 dist）不受影响。

**权衡说明**：sourcemap（.js.map / .d.ts.map）保留发布，便于 SDK 用户调试与 IDE 跳转；若未来希望进一步压缩体积，可在 build config 关闭 `declarationMap` 并用 `--sourcemap false` 出发布构建，属可选优化，本次不做。

**关联发现（已修复）**：`clean` 脚本依赖 `rimraf`，但该依赖并未在 `devDependencies` 中声明（AGENTS.md 声称有 v6.1.x，实际缺失），全新环境执行 `npm run clean` 必然失败。已将 clean 脚本改为 Node 内置 `fs.rmSync` 实现，零额外依赖。

### P2a — SDK 主链路不消费配置系统（已修复）

**现象**：`ConfigLoader`（TOML 文件 + `DEBUGGER_*` 环境变量）的实际消费者只有 CLI perf 命令（`src/cli/commands/perf/shared.ts` 的 `ensurePerfConfig`）。`Debugger` 主链路只接受显式 config 参数（`DebugConfigSchema.parse`）。README 与 AGENTS.md 将「配置管理」列为通用能力，SDK 用户设置 `DEBUGGER_HOST` / `DEBUGGER_PORT` 会静默无效。

**影响**：认知落差 —— 用户按文档配置环境变量后发现调试连接行为不符，且无任何报错提示。

**修改方案（短期，已落地）**：
1. 在 `src/sdk/config/loader.ts` 新增并导出 `resolveDebugConfig(overrides?, options?)`：走完整合并链（defaults → 全局 config.toml → 项目 .debugger.toml → `DEBUGGER_*` 环境变量）后取 `AppConfig.connection`，叠加显式 override，经 `DebugConfigSchema.parse` 校验返回。SDK 用户一行即可获得「文件 + 环境 + 代码」三源合并的连接配置。
2. `src/sdk/config/index.ts` 与 `src/sdk/index.ts`（经 re-export 自动进入根入口）导出该函数。
3. README 与 AGENTS.md 明确当前范围：`Debugger` 构造入口**不会自动读取** TOML/环境变量；需要文件/环境配置时用 `resolveDebugConfig()` 显式桥接。

**修改方案（长期，已落地）**：`Debugger.connect()` / `connectViaDaemon()` 已支持无参调用回落 `resolveDebugConfig()`，显式传参不做隐式合并。细化设计与测试见 `docs/plan/legacy-items-remediation-plan.md` 任务 1。

**涉及文件**：
- `src/sdk/config/loader.ts` — 新增 `resolveDebugConfig`
- `src/sdk/config/index.ts` — 导出
- `src/sdk/config/__tests__/resolve.test.ts` — 新增单测（`DEBUGGER_CONFIG_PATH` 指向临时目录，验证 TOML 与环境变量链路）
- `README.md` / `AGENTS.md` — 范围说明与用法示例

**验证方式**：`npm test -- src/sdk/config`；typecheck。

### P2b — examples 在安装包中不可用（已修复）

**现象**：5 个示例全部 `import ... from "../src/sdk/index.js"`（仓库内相对路径），而 `files` 白名单不含 `examples/` 与 `src/`。npm 用户拿到的包里没有可运行示例；`examples/README.md` 也未说明这一点。

**影响**：示例对包用户是死代码；新用户上手只能靠 README 内嵌片段。

**修改方案**：利用 Node.js 包自引用（self-reference）机制 —— package.json 已定义 `exports`，包内代码可用自己的包名导入自己。示例统一改为 `from "cli-debugger"`（解析到 `dist/`），并将 `examples/` 纳入 `files` 随包发布。仓库内运行需先 `npm run build`（自引用指向 dist 产物）。

**涉及文件**：
- `examples/*.ts`（5 个）— 导入改为 `"cli-debugger"`
- `examples/README.md` — 修正 Node 22+（原写 18+，与 `engines: >=22` 矛盾）、补充「先构建再运行」说明
- `package.json` — `files` 增加 `"examples"`

**验证方式**：构建后 `node -e "import('cli-debugger')"` 自引用解析成功；`npm pack --dry-run` 包含 examples。

### P3a — package.json 元数据缺失（已修复）

**现象**：`author` 为空、无 `repository` / `homepage` 字段。npm 页面缺仓库链接与源码入口。

**修改方案**：补 `repository`（atomgit 仓库地址）与 `homepage`；`bugs` 留空（atomgit 无标准 issues URL 模式，npm 会回退到 repository）。

**涉及文件**：`package.json`

### P3b — CLI 与 SDK 关系无文档说明（已修复）

**现象**：CLI（`dap` bin）不调用 `Debugger` SDK 类，而是直接操作 `SessionManager` 里的协议客户端或直接发 `DaemonClient.request()`；仅复用 SDK 的 `query.readSourceContext` 与 `config.detectProtocol`。这是有意设计（CLI 需要精细控制 attach 时机与生命周期），但无任何文档说明。

**影响**：维护者容易误以为 CLI 是 SDK 的封装而做出错误抽象；读者理解架构成本高。

**修改方案**：README 架构段落与 AGENTS.md 各补一节「CLI 与 SDK 的关系」，说明两条消费面共享 `SessionManager` 与 daemon 通道、但互不依赖对方的上层封装。

**涉及文件**：`README.md`、`AGENTS.md`

### P3c — Node 版本文档矛盾（已修复）

**现象**：`examples/README.md` 写 "Node.js 18+"，`engines` 与 README 均要求 >=22。且 npm `engines` 默认仅警告不拦截，20.x 用户可能得到隐晦的运行时错误。

**修改方案**：统一为 Node.js 22+，README 开头的环境要求处醒目标注。

**涉及文件**：`examples/README.md`、`README.md`

## 三、文档缺口补充（已落地）

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| `docs/deployment.md` | npm 全局/局部/npx 安装、daemon 生产运维（socket/token/log 位置、idle-timeout、容器与 systemd 注意事项）、环境变量清单、退出码表 | 新增 |
| `CHANGELOG.md` | 基于 git 历史与 README 项目状态整理 0.1.0 条目，含本次修复 | 新增 |
| `README.md` | 配置系统范围说明、`resolveDebugConfig` 用法、CLI/SDK 关系、Node 22+ 标注 | 更新 |
| `AGENTS.md` | 配置范围与 CLI/SDK 关系的英文说明（与 README 同步） | 更新 |

**评估后未落地项**（已于 `docs/plan/legacy-items-remediation-plan.md` 落地）：
- ~~`docs/sdk-api.md`（完整 API 参考）~~ → 已落地 typedoc（`npm run docs:api`，产物 `docs/api/` 不入库）
- ~~错误处理用户指南~~ → 已落地 `docs/errors.md`

## 四、验证基线

全部修改落地后需通过：

```bash
npm run clean && npm run build   # dist 无 __tests__
npm pack --dry-run               # 文件数/体积下降，含 examples
npm run typecheck                # 通过
npm test                         # 全部通过（基线 1860 passed / 2 skipped）
npm run lint                     # 无新增告警
```
