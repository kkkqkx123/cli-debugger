# 遗留任务细化修改方案

> 状态：三项遗留任务中，任务 1 与任务 3 随本文档一并落地；任务 2（typedoc）按"配置就绪、生成产物不入库"模式落地，具体见下文阻塞说明。
> 前置文档：`docs/plan/sdk-release-and-docs-remediation-plan.md`（上一轮的问题清单与已落地项）。

## 任务 1 — `Debugger.connect()` 无参回落 ConfigLoader（已落地）

### 目标

消除上一轮指出的认知落差：SDK 用户设置 `DEBUGGER_HOST` / `DEBUGGER_PORT` 或编写 `~/.config/debugger/config.toml` 后，期望 `Debugger` 能读到，但现状是入口只吃显式配置。

### 设计决策

1. **回落范围**：仅 `Debugger.connect(config?)` 与 `Debugger.connectViaDaemon(config?)` 两个入口。`launch`/`attach` 不支持无参 —— `program` 是必需字段，无参无意义。
2. **回落语义**：`config === undefined` 时走 `resolveDebugConfig()`（defaults → 全局 config.toml → 项目 .debugger.toml → `DEBUGGER_*` 环境变量）；`config` 传入时（对象或协议名字符串）**行为完全不变**，不做显式参数与文件/环境的隐式部分合并。理由：隐式合并会让"为什么 port 是这个值"变得不可推理；显式传入即表示用户接管全部连接参数。需要混合语义时由用户显式调用 `resolveDebugConfig(overrides)`，行为一目了然。
3. **向后兼容**：仅 API 面扩展（参数从必填变可选）。现有调用（传对象 / 传字符串）不受影响；TypeScript 侧无参调用此前是编译错误，现在成为合法路径，不存在破坏面。
4. **依赖方向**：`sdk/debugger.ts → sdk/config/index.js → config/loader.js`；loader 不回引 debugger，无循环依赖。
5. **失败语义**：无参回落时若本机无法建立连接（无目标监听），报连接错误而非配置错误 —— 与显式传参路径一致，不引入新的错误类型。

### 实现要点

- `src/sdk/debugger.ts`：`connect()` / `connectViaDaemon()` 签名改为 `config?: DebugConfig | PartialDebugConfig | string`；`config === undefined` 时 `await resolveDebugConfig()`；JSDoc 补充无参语义与示例。
- `src/sdk/__tests__/connect-fallback.test.ts`（新增）：以 `vi.hoisted` + `vi.mock` 拦截 `resolveDebugConfig`，验证 (a) 无参时回落函数被调用且结果被采用；(b) 显式传参时不触发回落。连接本身以真实 ECONNREFUSED 快速失败结束（与既有 debugger.test.ts 相同模式）。
- README「配置系统」章节、AGENTS.md 同步更新：从「需要文件/环境配置时显式桥接」升级为「无参即回落；显式传参优先且不隐式合并」。

### 验证

```bash
npm run typecheck
npx vitest run src/sdk        # 含新增 connect-fallback 测试
npm test                       # 全量回归
```

## 任务 2 — typedoc 生成 API 参考（配置落地，产物不入库）

### 决策

1. **生成而非手写**：`src/sdk/debugger.ts` 等源码已有完整 JSDoc；手写 API 文档必然双写漂移。引入 typedoc 从 `src/index.ts`（根入口）与 `src/perf/index.ts`（perf 入口）生成静态 HTML。
2. **产物不入库**：生成目录 `docs/api/` 加入 `.gitignore`。理由：生成物 1MB+ 且随每次发布过期；开发者/维护者本地 `npm run docs:api` 按需生成。
3. **入口**：`package.json` 新增 `"docs:api": "typedoc"`；配置文件 `typedoc.json`（entryPoints、out、中文 README 作为入口页、排除内部模块）。

### 兼容性结论（已验证）

typedoc 对 TypeScript 新大版本的解析器支持存在滞后风险。实测：typedoc 0.28.x + TypeScript 6.0.3 下 `npm run docs:api` 成功生成（0 错误、34 个"引用未收录类型"类 warning，非阻断，源于 `excludeInternal` 过滤，属预期）。若未来 TS 升级导致 typedoc 报错，按上文策略保留配置等 typedoc 跟进，不降级项目 TS 版本。

### 验证

```bash
npm run docs:api && ls docs/api   # ✅ 实测产出 HTML（assets/classes/functions/interfaces/...）
```

## 任务 3 — 用户侧错误处理手册（已落地）

### 决策

沉淀 `docs/errors.md`，面向 SDK/CLI 用户（非贡献者），覆盖四类错误的统一处理模式与恢复建议：

| 错误类 | 定义位置 | 标识形式 |
| --- | --- | --- |
| `APIError` | `src/protocol/errors.ts:217` | `type`（connection/protocol/command/input/internal 五类）+ 数字 `code`（2xxx 连接 / 3xxx 资源 / 4xxx 协议 / 5xxx 内部 / 6xxx Delve 专属）+ `context` |
| `DaemonError` | `src/daemon/client.ts:21` | 字符串 `code`（connection_closed / timeout / protocol_mismatch / no_session / session_not_found / method_not_allowed / unsupported_operation / unknown_command / invalid_params / session_failed / shutting_down） |
| `PerfError` | `src/perf/errors.ts:43` | `perf.*` 字符串 code + `suggestions[]` 恢复建议 |
| `AssertionError` | `src/sdk/assert/index.ts:53` | `detail`（expected/actual/name）结构化诊断 |

### 内容结构

1. 错误类层次总览表（含 `instanceof` 判别方式）
2. `APIError` 五类 `ErrorType` × 数字 code 段完整表（来自 `ErrorCodes`）
3. `DaemonError` 全量字符串 code 表 + 典型场景与恢复动作（对接 deployment.md 常见问题）
4. `PerfError` code 表（来自 `PerfErrorCode` 常量）
5. `AssertionError` 结构与 CI 中断言失败的处理示例
6. 序列化说明（`APIError.toJSON()` / `PerfError` JSON 形态），供日志采集
7. 统一处理示例代码（TypeScript）

### 维护约定

错误码新增时同步更新该手册；手册表与源码常量一一对应，便于 review 时核对。

## 落地文件清单

| 类别 | 文件 |
| --- | --- |
| 方案 | `docs/plan/legacy-items-remediation-plan.md`（本文档） |
| 代码 | `src/sdk/debugger.ts`（connect/connectViaDaemon 回落） |
| 测试 | `src/sdk/__tests__/connect-fallback.test.ts`（新增） |
| 工具 | `typedoc.json`、`package.json`（docs:api script + typedoc devDep）、`.gitignore` |
| 文档 | `docs/errors.md`（新增）、`README.md`、`AGENTS.md`、`CHANGELOG.md`、上轮 plan 文档状态更新 |
