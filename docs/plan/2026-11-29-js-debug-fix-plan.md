# JS 调试集成问题修复计划

- 日期：2026-11-29
- 状态：已实施（实施注记见文末）
- 范围：`js-debug`（Node.js CDP 直连）通路的缺陷修复与设计修正
- 关联文档：`docs/plan/2026-11-29-js-python-debug-support.md`（js/python 支持设计与方案 B 放弃记录）、`AGENTS.md`

---

## 1. 背景与来源

本计划来自 2026-11-29 的两轮设计评审与一组实验复验：

1. **集成评审**：对 js-debug 协议层 / daemon launch 集成 / CLI / SDK 全链路的合理性分析，识别出 1 个 P0 结构性缺陷、2 个 P1 语义缺陷、若干 P2/P3 问题；
2. **方案 B 放弃决策复验**：用裸 CDP WebSocket 客户端（node v22.11.0）复验了 `docs/plan/2026-11-29-js-python-debug-support.md` §10.1 的三条实证——实证 3 成立（`--inspect-brk` 目标被直连 attach 后永久冻结：`scriptParsed` 正常到达但 `paused` 永不到达、`Debugger.resume` 被拒、`Debugger.pause`/`runIfWaitingForDebugger` 均无效）；同时实验证明 `--inspect` 目标上 `Debugger.enable → Debugger.pause → paused(reason=other) → Debugger.resume` 闭环完全可用。

后者直接给出 P0 缺陷（launch 竞态）的修复路径：**connect 后立即主动 `Debugger.pause`**，等效"启动即暂停"，不再要求目标程序自带睡眠窗口。

## 2. 问题清单

| # | 级别 | 问题 | 位置 |
|---|---|---|---|
| F1 | P0 | **launch 模式竞态**：`--inspect` 启动即运行，`waitForPort` 探测成功即返回，但客户端还要经历 HTTP 发现 → WS 握手 → `Debugger.enable` → `setBreakpoint`；无睡眠窗口的真实程序在断点设置前可能已跑完。当前 e2e 全靠 fixture 硬编码 `sleep(3000)` 掩盖 | `src/protocol/js-debug/cdp-client.ts:96-126`、`tests/e2e/fixtures/js/simple_app.js:36` |
| F2 | P1 | **port 语义违反直觉**：实际连接端口是 `port + 1000` 派生值。CLI 默认 9229（用户心智 = node inspector 默认端口），attach `node --inspect`（监听 9229）实际去连 10229，必然失败；e2e 被迫双写 `port`/`cdpPort` 绕过派生规则 | `src/protocol/js-debug/adapter.ts:22`、`src/protocol/js-debug/cdp-client.ts:840-846` |
| F3 | P1 | **`resolveCdpPort` 双份实现**：adapter.ts 与 cdp-client.ts 各自实现同一派生规则，launch 端口与连接端口存在漂移隐患 | 同上 |
| F4 | P2 | **stepXXX 无守卫**：`stepInto/stepOver/stepOut` 直接 `this.transport!.send(...)`，未连接时抛 TypeError 而非 APIError；未暂停时 CDP 报错信息不可读（suspend/resume 均有守卫，唯独 step 没有） | `src/protocol/js-debug/cdp-client.ts:270-280` |
| F5 | P2 | **jsEval context 类型错误**：把 `"hover"`/`"watch"` 字符串传给 CDP `Runtime.evaluate` 的 `context`（该字段是数字 executionContextId），CDP 会拒绝 | `src/protocol/js-debug/cdp-client.ts:517-528` |
| F6 | P2 | **version() 恒返回 "N/A"**：`getRuntimeInfo()` 能通过 `process.version` 获取真值，`version()` 未复用 | `src/protocol/js-debug/cdp-client.ts:157-164` |
| F7 | P2 | **输出能力三处硬编码**：`backend.ts:54`（`DAP_PROTOCOLS`——js-debug 并非 DAP，命名误导）+ `server.ts:352`、`server.ts:697` 各自硬编码同一协议列表 | `src/daemon/backend.ts`、`src/daemon/server.ts` |
| F8 | P2 | **launch 端口占用无 precheck**：node `--inspect` 端口被占时静默递增端口，`waitForPort` 可能探测到错误端口（甚至是其他进程的 inspector）；设计文档 §8 承诺的 EADDRINUSE 处理未实现 | `src/daemon/launch.ts:683-724` |
| F9 | P2 | **注释/文档漂移**：`client.ts:6` 说 daemon 用 `--inspect-brk` 启动（实际 `--inspect`）；e2e 头注释残留方案 B 的 `CLI_DEBUGGER_JS_DEBUG_ADAPTER` 描述（实测不使用）；`launch.test.ts:47` 注释描述 port+1000；原设计文档 §10.1.3 表述有误（scriptParsed 实际到达） | 多处 |
| F10 | P3 | 事件等待 50ms 轮询、队列 1000 条溢出静默丢最老事件、条件断点 fail-open 无标注、TS sourceMap 未实现但 `supportedLanguages()` 声明 typescript | `cdp-client.ts:615-657,798-803` |

## 3. 修改方案

### 3.1 F1 — 入口暂停（entry pause）

`CdpDebugClient.connect()` 在 `Debugger.enable` 成功后，若判定为 launch 会话，立即调度 `Debugger.pause`（置 `expectedPause = true`，事件映射为 `pause` 类型，与 `suspend()` 语义一致）。

- 判定 `shouldPauseOnAttach()`：`entryPause === false` → 不暂停；`entryPause === true` → 总是暂停；默认 → `program` 存在且 `launch !== false`（即 daemon 托管 launch 路径）时暂停。attach 会话（无 program 或 `launch: false`）不受影响。
- 时序说明：pause 在下一条 JS 语句边界触发。目标正在同步执行时立即冻结；目标在 async 等待中时于事件循环下一个边界冻结。竞态窗口从"完整 connect+enable+setBreakpoint 链路"缩小到"连接建立时长"。
- 复验依据：`--inspect` 目标上 pause→paused→resume 闭环实验可用（见 §1）。

### 3.2 F2/F3 — port 语义统一 + 去重

- `resolveCdpPort` 改为 `显式 cdpPort ?? config.port`，**废除 `port + 1000` 派生**。`port` 从此语义统一为 inspector 端口：launch 用它启动 `node --inspect=<host>:<port>`，attach 直连它。
- `cdp-client.ts` 删除私有 `resolveCdpPort`，改用 `adapter.ts` 导出函数（单一事实来源）。
- 兼容性：显式 `cdpPort` 配置仍优先生效；派生行为变更对旧用户是一次性 breaking（旧行为本身在 attach 场景必然失败，保留无意义）。

### 3.3 F4 — step 守卫

`stepInto/stepOver/stepOut` 收敛到私有 `stepCommand()`：连接检查（ConnectionError，与 suspend/resume 一致）+ 暂停态检查（CommandError/ProtocolError，错误信息明确指引先暂停）。

### 3.4 F5 — jsEval 修复

`"repl"/"hover"/"watch"` 是 UI 层概念，不再透传给 CDP；补充连接守卫（APIError 而非 TypeError）。

### 3.5 F6 — version() 缓存真实版本

`connect()` 成功后 fire-and-forget 探测 `process.version` 缓存到 `runtimeVersion`；`version()` 返回缓存值（失败回退 "N/A"），不阻塞 connect。

### 3.6 F7 — 输出能力集合统一

`backend.ts` 的 `DAP_PROTOCOLS` 重命名为 `OUTPUT_PROTOCOLS` 并导出（语义：客户端会上报目标输出事件的协议）；`server.ts` 两处硬编码改用该集合。能力集中定义从三处收敛为一处（client 自声明能力列为后续演进）。

### 3.7 F8 — launch 端口占用 precheck

`launchTarget()` 对 js-debug：spawn 前用 TCP 探测目标 inspector 端口，已占用则抛 `LaunchError("port_in_use")` 并给出换端口/显式 cdpPort 指引，避免 node 静默递增端口导致探测错位。

### 3.8 F9 — 注释/文档修正

- `client.ts` 头注释：`--inspect-brk` → `--inspect` + 入口暂停说明；
- `launch.ts` `buildLaunchSpec` case 注释同步；
- e2e 三个文件删除方案 B 残留的 Prerequisites 描述；
- 原设计文档追加"复验注记"（§10.5），修正 §10.1.3 表述误差而不篡改历史记录。

### 3.9 F10 — 明确为后续项，不在本次实施

事件轮询改 Promise resolver、溢出告警、fail-open 事件标注、TS sourceMap（可基于 `scriptParsed.sourceMapURL` 在方案 C 内实现）均记录于 §5 后续项。

## 4. 本次实施范围

| 文件 | 改动 |
|---|---|
| `src/protocol/js-debug/adapter.ts` | resolveCdpPort 语义统一 |
| `src/protocol/js-debug/cdp-client.ts` | 入口暂停、端口复用、step 守卫、jsEval 修复、version 缓存、头注释 |
| `src/protocol/js-debug/client.ts` | 头注释修正 |
| `src/daemon/launch.ts` | 端口占用 precheck、注释修正 |
| `src/daemon/backend.ts` | `OUTPUT_PROTOCOLS` 导出 |
| `src/daemon/server.ts` | 两处硬编码改用集合 |
| `src/protocol/js-debug/__tests__/adapter.test.ts` | 断言 9229 |
| `src/daemon/__tests__/launch-js.test.ts` | 断言 9229 |
| `src/protocol/js-debug/__tests__/client.test.ts` | 新增入口暂停判定 / jsEval / step 守卫用例 |
| `tests/e2e/scenarios/js/launch.test.ts` | 入口暂停断言（waitForStopEvent→pause、threadState→suspended、真实 resume）+ 注释 |
| `tests/e2e/scenarios/js/basic-debug.test.ts`、`breakpoint.test.ts` | 头注释修正 |
| `docs/plan/2026-11-29-js-python-debug-support.md` | 追加复验注记 |

## 5. 任务拆解与验收标准

| # | 任务 | 验收 |
|---|---|---|
| T1 | F1 入口暂停 + e2e 断言 | launch.test.ts 断言 connect 后收到 `pause` 停止事件且线程 suspended；attach 场景不暂停（既有 e2e 不回归） |
| T2 | F2/F3 port 语义 + 去重 | adapter/launch-js 单测断言 9229；attach 直连 port 可用 |
| T3 | F4/F5/F6 客户端健壮性 | 新单测：未连接 step 抛 APIError、未暂停 step 抛 ProtocolError、jsEval 不向 CDP 传 context 字符串、version 返回真实版本 |
| T4 | F7 能力集合统一 | typecheck 通过，server/backend 行为不变 |
| T5 | F8 端口 precheck | 端口被占时报 `port_in_use` 与指引 |
| T6 | F9 文档修正 | 注释与实现一致 |
| T7 | 全量验证 | `npm run typecheck`、`npm run lint`、`npm test`（单元）、js e2e 全绿 |

### 后续项（不在本次范围）

1. 事件等待 50ms 轮询 → transport 回调驱动 Promise resolver；
2. 事件队列溢出计数与告警；
3. 条件断点 fail-open 时在事件 data 中标注评估失败原因；
4. TS sourceMap 支持（基于 `scriptParsed.sourceMapURL`）；
5. worker_threads 多 isolate 支持（CDP Target domain）；
6. daemon 能力改由 client 自声明（彻底移除 daemon 侧协议名清单）；
7. 客户端侧复验方案 B 实证 2（需 vscode-js-debug standalone 环境）。

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 入口暂停改变 launch 会话首事件语义（首个停止事件为 `pause`） | 依赖"首事件=断点"的调用方受影响 | 事件类型语义本就区分 `pause`/`breakpoint`；e2e launch 用例固化新语义；文档记录 |
| port+1000 废除影响存量 launch 配置 | 旧脚本若依赖隐式 10229 会变化 | 显式 `cdpPort` 仍优先；变更记录于计划文档；旧行为在 attach 场景本就不可用 |
| 入口暂停在目标秒退（极短脚本）时无效 | pause 发出前目标已退出，竞态残余 | 极端场景无解（--inspect-brk 不可恢复已实证）；pause 已把窗口缩至连接时长；文档说明 |
| launch precheck 误报（TIME_WAIT 等） | 正常 launch 被拒 | TCP 可连接仅在有监听者时成立，TIME_WAIT 不影响；错误信息含指引 |

---

## 7. 实施注记（2026-11-29）

全部按 §4 范围实施完成：

1. **入口暂停**：`CdpDebugClient.connect()` 在 enable 后对 launch 会话（program + launch !== false，可被 `entryPause` 显式覆盖）调度 `Debugger.pause`；`launch.test.ts` 新增断言：connect 后 `waitForStopEvent` 收到 `pause` 事件、线程 suspended、`resume()` 真实生效后输出被捕获——fixture 的 3 秒睡眠窗口不再是正确性依赖。
2. **端口语义**：`resolveCdpPort` 返回 `cdpPort ?? config.port`，client/launch 共用 adapter 单一实现；attach `--port 9229` 即直连 9229。
3. **健壮性**：step 三命令收敛 `stepCommand()`（连接 + 暂停态守卫）；jsEval 不再向 `Runtime.evaluate` 透传 UI context 字符串并补充连接守卫；`version()` 返回 connect 后缓存的真实 `process.version`。
4. **能力集合**：`OUTPUT_PROTOCOLS` 单点定义，`server.ts` 两处兜底分支复用。
5. **launch precheck**：js-debug spawn 前探测 inspector 端口占用，报 `port_in_use`。
6. **验证**：`npm run typecheck` 0 错误；`npm run lint` 0 错误；单元测试全绿；`tests/e2e/scenarios/js` 全部通过（launch 用例在新语义下验证入口暂停与真实 resume）。
