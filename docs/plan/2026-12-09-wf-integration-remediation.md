# wf-integration 外部集成问题清单与修改方案

日期：2026-12-09
状态：已实施（部分项列为后续）
基线：提交 09443bb（add support for external integration）
范围：cli-debugger 仓库对外部集成提供的能力面（版本探针、daemon 版本暴露、debug-service skill、部署调用约定）的缺陷修复与契约加固。三跳解析、fail-closed、熔断、六道门、热重配、目标 allowlist 等属 wf-integration / wf-tools 侧，不在本仓库范围内，本方案只描述本仓库应交付的契约与载体。

## 一、问题清单

对 09443bb 做代码评审并实际构建、运行验证后，确认以下问题（严重度：P0 阻断 / P1 高 / P2 中 / P3 低）。

| 编号 | 严重度 | 问题 | 位置 |
| --- | --- | --- | --- |
| R1 | P1 | `dap-call.mjs` 入口校验 `if (!explicit \|\| explicit === "--" \|\| dashdash === 2)` 会在 `explicit === "--"` 时直接 usage 退出，导致后续 `if (explicit === "--")` 分支成为死代码；`--` 形态、`DAP_BIN` 回退、PATH `dap` 回退全部不可达，与脚本头注释自述的三种解析来源矛盾。`dashdash === 2` 与 `explicit === "--"` 等价，纯冗余。 | `skills/debug-service/scripts/dap-call.mjs:13,20,26` |
| R2 | P1 | 任务清单"cli-debugger 机器契约冻结"未落地：无任何针对 `dap version` 输出信封、daemon `packageVersion`、IPC 协议版本的契约测试，"信封字段缺失即测试失败"无从体现。 | `src/cli/commands/meta.ts`、`src/daemon/server.ts`、`src/version.ts`（均无测试） |
| R3 | P2 | `daemon status --json` 实测为多行碎片化 JSON（每行一个单键对象），与 `dap version --json` 的单一对象信封 `{"version":{...}}` 风格不一致，机器消费方无法稳定解析。属既有全局 `writeResult` 设计问题，需统一信封规范后再改造，本轮不改。 | `src/cli/formatter.ts:598`、`src/cli/commands/daemon.ts:119-166` |
| R4 | P2 | `debug-service` skill 元数据未声明依赖 tool，设计第 6 节与任务清单的"依赖 tool 在 skill 元数据声明、缺失时加载失败"未达成。 | `skills/debug-service/SKILL.md:1-5` |
| R5 | P2 | `PACKAGE_VERSION` 硬编码于 `src/version.ts`，与 `package.json` 的 `version` 为两份独立来源，无构建注入、无一致性校验，存在发版漂移风险。 | `src/version.ts:11`、`package.json:3` |
| R6 | P3 | daemon hello 响应新增 `packageVersion`，但 `DaemonClient.connect` 仅解析 `protocolVersion`，hello 的 `packageVersion` 无消费者（status 路径才有）。 | `src/daemon/server.ts:665`、`src/daemon/client.ts:94` |
| R7 | P3 | `check-env.mjs` 以 `probe.split(" ")` 拆分探针参数，路径或参数含空格会被错误拆分；且依赖 `writeResult` 恰好输出 `{"version":{...}}` 的隐式形状，无测试锁定。 | `skills/debug-service/scripts/check-env.mjs:37,50` |
| R8 | P3 | 文档口径不一致：`deployment.md` 退出码表（1 常规/2 不可达/3 工具不可用/4 权限不足）与代码 `formatter.ts` 的 ErrorType→退出码映射（input=1/connection=2/protocol=3/command=4/internal=5）及 skill `error-mapping.md` 不符；安装章节 `npx` 示例未标注"仅开发联调"；设计文档"六个子路径"与实际 exports 子路径数量不符。 | `docs/deployment.md:20,143-149`、`docs/plan/2026-12-09-wf-integration-design.md:38` |
| R9 | P3 | `dap-call.mjs` 在 Windows 上 `spawn("dap", ...)` 无法直接执行 `.cmd` 垫片，需宿主环境支持或显式 `shell`；属平台可执行体形态问题，本轮不改代码，仅记录。 | `skills/debug-service/scripts/dap-call.mjs:41` |

## 二、修改方案（本轮实施项）

本轮聚焦"本仓库可独立闭环、低风险、高价值"的修复，即 R1、R4、R5、R7、R8，并为 R2 补齐核心契约测试。R3、R6、R9 列为后续（见第三节）。

### R1 修复 dap-call.mjs 参数解析（P1）

目标：让脚本头注释自述的三种解析来源全部可用，消除死代码。

方案：重写参数解析，约定

- `dap-call.mjs <dap-bin> <args...>`：显式可执行体；
- `dap-call.mjs <dap-bin> -- <args...>`：显式可执行体 + `--` 分隔；
- `dap-call.mjs -- <args...>`：可执行体取 `DAP_BIN`，否则回退 PATH 上的 `dap`；
- 无可执行体且无 `--`、或无任何 dap 参数时报 usage 并退出 1。

验收：`dap-call.mjs -- version --json`（配 `DAP_BIN`）与 `dap-call.mjs <bin> version --json` 均能透传执行；无参数报 usage。

涉及文件：`skills/debug-service/scripts/dap-call.mjs`。

### R2 补齐机器契约测试（P1）

目标：把版本探针信封、daemon 版本暴露、IPC 协议版本纳入测试，契约字段缺失即失败。

方案：

- 将 `meta.ts` 中版本信息构造抽为纯函数 `buildVersionInfo()` 并导出，命令动作复用；新增单测断言字段集合固定为 `package / protocolVersion / node / platform`，且 `package === PACKAGE_VERSION`、`protocolVersion === PROTOCOL_VERSION`。
- 在 daemon server 测试中通过真实 socket 请求 `status`，断言返回含 `packageVersion === PACKAGE_VERSION` 与 `protocolVersion === PROTOCOL_VERSION`。

验收：`npm test` 中相关用例通过；删除任一信封字段或用例断言失败。

涉及文件：`src/cli/commands/meta.ts`、`src/cli/commands/__tests__/meta.test.ts`（新增）、`src/daemon/__tests__/server.test.ts`。

### R4 声明 skill 依赖 tool（P2）

方案：在 `SKILL.md` frontmatter 增加结构化依赖声明字段 `requires.tools`，并在 Prerequisites 段说明加载器应在缺依赖时拒绝加载。说明：本仓库仅提供声明，实际"加载失败"由宿主 skill loader 实施。

验收：frontmatter 含 `requires.tools: [dap]`；正文与脚本引用一致。

涉及文件：`skills/debug-service/SKILL.md`。

### R5 版本单一来源防漂移（P2）

方案：新增单测读取 `package.json`，断言 `PACKAGE_VERSION` 与之一致；在 `version.ts` 注释补充"由测试保证与 package.json 同步"。不改变 tsc 构建链路，避免引入构建期代码生成。

验收：`npm test` 中版本一致性用例通过；篡改任一侧版本即失败。

涉及文件：`src/version.test.ts`（新增）、`src/version.ts`（注释）。

### R7 增强 check-env.mjs 探针解析（P3）

方案：探针参数改用 `/\S+/` 分词（`match(/\S+/g)`），过滤空串；对 `DAP_PROBE_ARGS` 与默认值统一处理。保留对 `{"version":{...}}` 信封的解析，并在注释标注该形状与 `dap version --json` 的契约关系。

验收：默认探针与自定义 `DAP_PROBE_ARGS` 均正常；不可用时报 FAIL 且退出 1。

涉及文件：`skills/debug-service/scripts/check-env.mjs`。

### R8 文档口径对齐（P3）

方案：

- `deployment.md` 退出码表改为按 ErrorType 映射：0 成功、1 输入错误、2 连接/目标不可达、3 协议错误（含 await 超时）、4 命令错误、5 内部错误；
- 安装章节 `npx` 示例补注"仅用于开发联调，不用于受监管常驻进程"；
- 设计文档"六个子路径"改为对 `package.json` exports 的准确描述。

验收：文档退出码与 `formatter.ts` 一致；npx 用途边界明确。

涉及文件：`docs/deployment.md`、`docs/plan/2026-12-09-wf-integration-design.md`。

## 三、后续项（不在本轮实施）

- R3 统一机器输出信封：需先定义全局 JSON 信封规范（单对象、固定字段、退出码内嵌），再改造 `daemon status` 等命令并补快照测试；影响面为全局 `writeResult` 的调用方，单独排期。
- R6 hello 的 `packageVersion` 消费：可让 `DaemonClient` 在握手诊断/版本兼容判断中使用，或移除冗余字段；与 wf-integration 侧"版本冲突为 terminal 错误"一并设计。
- R9 Windows `.cmd` 垫片：需在受监管 sidecar 的启动装配层统一处理平台可执行体形态（发布资产平台适配），调用点脚本不单独做解释器拼接。

## 四、验证策略

- 类型检查：`npm run typecheck`（输出重定向到临时文件后阅读）。
- 单元测试：`npm test`，重点覆盖 `src/version.test.ts`、`src/cli/commands/__tests__/meta.test.ts`、`src/daemon/__tests__/server.test.ts`。
- 脚本实测：构建后以 `DAP_BIN` 指向构建产物，运行 `dap-call.mjs` 各形态与 `check-env.mjs`。
- 离线约束：验证不触发网络安装。

## 五、改动文件汇总

- 新增：`docs/plan/2026-12-09-wf-integration-remediation.md`（本文档）、`src/version.test.ts`、`src/cli/commands/__tests__/meta.test.ts`
- 修改：`skills/debug-service/scripts/dap-call.mjs`、`skills/debug-service/scripts/check-env.mjs`、`skills/debug-service/SKILL.md`、`src/cli/commands/meta.ts`、`src/version.ts`、`src/daemon/__tests__/server.test.ts`、`docs/deployment.md`、`docs/plan/2026-12-09-wf-integration-design.md`
